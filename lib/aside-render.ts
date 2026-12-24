/**
 * lib/aside-render.ts — render local HTML through a browser: Aside first,
 * gstack's own headless browser as the fallback.
 *
 * The Aside AI browser (macOS 15+, aside.com) is the primary browser for
 * every skill. When it is not installed or not running (Linux, Windows, a
 * closed app), the same RenderSpec runs through the `browse` daemon (gstack's
 * Playwright/Chromium engine, built by ./setup) — `render()` picks the engine,
 * `RenderResult.engine` says which one ran. Local-HTML jobs (make-pdf's print
 * pipeline, the diagram render bundle, design previews) all come through here.
 *
 * How the Aside path works (every fact verified against Aside CLI 1.26):
 *   1. Aside refuses `file://` URLs ("Cannot navigate to a file URL without
 *      local file access"), so the HTML's directory is served over loopback
 *      with Bun.serve on an ephemeral port for the duration of ONE render.
 *      An http(s) `file` is opened as it is and nothing is served.
 *   2. One `aside repl` process runs ONE generated script: open the page,
 *      wait, run the steps in order, close the tab. Nothing persists between
 *      `aside repl` calls and tabs die with the script, so a render is always
 *      a single script.
 *   3. Artifacts come back over stdout as `ARTIFACT <step> <base64>` lines and
 *      this module writes them to each step's `out`. A one-shot `aside repl`
 *      deletes its session directory when the script ends and its sandbox
 *      refuses every other path, so nothing saved to disk survives (#4784).
 *   4. PDFs go through raw CDP `Page.printToPDF` (via `page._sendToTarget`)
 *      so header/footer templates, tagged PDF, and document outline keep
 *      working — `page.pdf()` exposes only the Playwright subset.
 *   5. Screenshots at a given width use CDP `Emulation.setDeviceMetricsOverride`
 *      (there is no `setViewportSize`).
 *   6. The CLI exit code is 0 even when the script throws; truth is the
 *      `GSTACK_RENDER_OK` sentinel on stdout. A `[error` line means failure.
 *
 * How the browse path works: the same loopback server (so relative fetches
 * and assets behave identically), then one daemon CLI call per action —
 * `newtab --json`, `goto`, `js` (or `eval <file>` past MAX_INLINE_JS_CHARS)
 * polling for readiness, `pdf --from-file`, `viewport` + `screenshot`,
 * `js`/`eval --out` (the daemon decodes data: URLs), and
 * `closetab` in a finally. Artifacts are written under /tmp (the daemon's
 * safe-dirs policy) and copied to the caller's paths. The console-error
 * bookkeeping is best-effort: after a `cookie-import` the daemon refuses `js`
 * on other origins, and a pdf/screenshot-only spec must still print. Not
 * mirrored on this path: pageRanges/scale, screenshot quality, the 2x default
 * device scale, and an eval step's deviceScaleFactor and mobile (the browse
 * daemon's `viewport` takes a size alone).
 *
 * Node builtins + Bun only (bun build --compile embeds this into make-pdf).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

export const RENDER_SENTINEL = 'GSTACK_RENDER_OK';
const BRIDGE_UNAVAILABLE_PREFIX = 'GSTACK_BRIDGE_UNAVAILABLE';
const DEFAULT_TIMEOUT_MS = 120_000;
/** Slack over the script budget so the `aside repl` process can wind down before we kill it;
 *  it also scales runProc's kill and give-up allowances. GSTACK_RENDER_SLACK_MS lets tests shrink it. */
function processSlackMs(): number {
  const ms = Number(process.env.GSTACK_RENDER_SLACK_MS);
  return Number.isInteger(ms) && ms > 0 ? ms : 10_000;
}
/** Default budget for a waitFor selector/expression, on either engine. */
const DEFAULT_WAIT_MS = 30_000;
/** Default cap (chars) on an inline eval result. */
const DEFAULT_MAX_INLINE = 20_000;
/** Screenshot height when only a width is given (4:3). */
const DEFAULT_ASPECT = 0.75;
/** Widths at or below this emulate a mobile device. */
const MOBILE_MAX_WIDTH = 1024;
/** Device scale for sized screenshots on the Aside path (the daemon keeps its own scale: a change there rebuilds its context). */
const DEFAULT_DEVICE_SCALE = 2;
/** The page-number footer shared by make-pdf, gstack-render and the browse `pdf` command. */
export const PAGE_NUMBER_FOOTER = '<div style="font-size:9pt; font-family:Helvetica,Arial,sans-serif; color:#666; width:100%; text-align:center;"><span class="pageNumber"></span> of <span class="totalPages"></span></div>';

// ─── Availability ────────────────────────────────────────────────────────────

export type AsideProbe =
  | { ok: true; version: string }
  | { ok: false; reason: 'NEEDS_ASIDE' | 'ASIDE_NOT_RUNNING'; detail: string };

/** Same probe the skills run in BROWSER SETUP: binary present, app answering. Aside ships only for macOS, so any other platform answers NEEDS_ASIDE without spawning. */
export function probeAside(timeoutMs = 30_000, platform: NodeJS.Platform = process.platform): AsideProbe {
  if (process.env.GSTACK_SKIP_ASIDE === '1') {
    return { ok: false, reason: 'NEEDS_ASIDE', detail: 'GSTACK_SKIP_ASIDE=1 — Aside skipped by request' };
  }
  if (platform !== 'darwin') {
    return { ok: false, reason: 'NEEDS_ASIDE', detail: `Aside is macOS-only (this is ${platform})` };
  }
  const which = spawnSync('aside', ['--version'], { encoding: 'utf8', timeout: 10_000 });
  if (which.error) {
    return { ok: false, reason: 'NEEDS_ASIDE', detail: 'the `aside` CLI is not on PATH — install the Aside browser (macOS 15+) from aside.com' };
  }
  if (which.status !== 0) {
    // Present but not answering: the same class the skills' bash probe reports
    // (open or repair the app), never "install it".
    return { ok: false, reason: 'ASIDE_NOT_RUNNING', detail: `\`aside --version\` exited ${which.status}: ${(which.stderr || which.stdout || '').trim().slice(0, 300) || 'no output'}` };
  }
  const probe = spawnSync('aside', ['repl', 'console.log("ASIDE_READY " + pwd)'], { encoding: 'utf8', timeout: timeoutMs });
  const out = `${probe.stdout ?? ''}${probe.stderr ?? ''}`;
  if (!/^ASIDE_READY /m.test(out)) {
    return { ok: false, reason: 'ASIDE_NOT_RUNNING', detail: (out.trim() || probe.error?.message || 'no answer from the Aside app').slice(0, 400) };
  }
  return { ok: true, version: (which.stdout ?? '').trim() };
}

// ─── Spec ────────────────────────────────────────────────────────────────────

/** CDP Page.printToPDF options, plus an optional Paged.js wait. Inches for paper/margins. */
export interface PdfStepOptions {
  paperWidth?: number;
  paperHeight?: number;
  landscape?: boolean;
  marginTop?: number;
  marginRight?: number;
  marginBottom?: number;
  marginLeft?: number;
  displayHeaderFooter?: boolean;
  headerTemplate?: string;
  footerTemplate?: string;
  printBackground?: boolean;
  preferCSSPageSize?: boolean;
  generateTaggedPDF?: boolean;
  generateDocumentOutline?: boolean;
  pageRanges?: string;
  scale?: number;
  /**
   * Wait (≤3s, non-fatal) for `window.__pagedjsAfterFired` before printing —
   * only for pages that load Paged.js themselves (gstack-render
   * --wait-pagedjs). make-pdf ships no pagination script and never sets it:
   * its TOC page numbers come from make-pdf/src/toc-pages.ts.
   */
  waitForPagedJs?: boolean;
}

export type RenderStep =
  | { kind: 'pdf'; out: string; options?: PdfStepOptions }
  | { kind: 'screenshot'; out: string; width?: number; height?: number; deviceScaleFactor?: number; mobile?: boolean; fullPage?: boolean; selector?: string; type?: 'png' | 'jpeg'; quality?: number }
  /**
   * Evaluate a JS expression in the page (promises are awaited). With `out`,
   * the result is written to that file: strings verbatim; `data:` URLs are
   * decoded to bytes; other values as JSON. Without `out`, the result comes
   * back in `RenderResult.evals` (strings are truncated to `maxInline` chars).
   * With `width`, the viewport is set before the eval the way a sized
   * screenshot sets it, and cleared after.
   */
  | { kind: 'eval'; expression: string; out?: string; maxInline?: number; width?: number; height?: number; deviceScaleFactor?: number; mobile?: boolean };

export interface RenderSpec {
  /** Absolute path of the HTML file to open, or an http(s) URL (opened as it is, nothing served). */
  file: string;
  /** Directory served over loopback (default: the file's directory). Must contain `file`. */
  serveRoot?: string;
  /** Readiness: a selector that must be attached, and/or an expression that must be truthy. */
  waitFor?: { selector?: string; expression?: string; timeoutMs?: number };
  steps: RenderStep[];
  /** Whole-script budget passed to the `aside repl` process. Aside caps a script at 120s. */
  timeoutMs?: number;
  /** Start no browse call after `timeoutMs`. By default each late call still gets a second. */
  strictTimeout?: boolean;
}

export type RenderEngine = 'aside' | 'browse';

export interface RenderResult {
  ok: boolean;
  /** Which browser ran the spec (absent when none could). */
  engine?: RenderEngine;
  /** Files written on the caller's side, in step order (steps without `out` contribute nothing). */
  outputs: string[];
  /** Inline eval results keyed by step index. */
  evals: Record<number, string>;
  stdout: string;
  error?: string;
}

// ─── Paper + margin helpers (make-pdf's option shapes → CDP inches) ──────────

const PAPER_INCHES: Record<string, [number, number]> = {
  letter: [8.5, 11], legal: [8.5, 14], tabloid: [11, 17], ledger: [17, 11],
  a0: [33.1, 46.8], a1: [23.4, 33.1], a2: [16.54, 23.4], a3: [11.7, 16.54], a4: [8.27, 11.7], a5: [5.83, 8.27], a6: [4.13, 5.83],
};

/** "1in" | "20mm" | "72px" | "2cm" | "12pt" | bare number (px) → inches. */
export function lengthToInches(v: string | number | undefined): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'number') return v / 96;
  const m = String(v).trim().match(/^([0-9]*\.?[0-9]+)\s*(in|mm|cm|px|pt)?$/i);
  if (!m) throw new Error(`unsupported length: ${v}`);
  const n = parseFloat(m[1]);
  switch ((m[2] || 'px').toLowerCase()) {
    case 'in': return n;
    case 'mm': return n / 25.4;
    case 'cm': return n / 2.54;
    case 'pt': return n / 72;
    default: return n / 96;
  }
}

/** Paper format name → [width, height] in inches; undefined for unknown names. */
export function paperInches(format: string | undefined): [number, number] | undefined {
  if (!format) return undefined;
  return PAPER_INCHES[format.toLowerCase()];
}

// ─── Script generation ───────────────────────────────────────────────────────

const HOOK = `(() => { window.__gstackErrs = window.__gstackErrs || []; const oe = console.error; console.error = (...a) => { window.__gstackErrs.push(a.map(String).join(" ")); oe.apply(console, a); }; window.addEventListener("error", e => window.__gstackErrs.push("uncaught: " + e.message)); })()`;


function artifactName(i: number, out: string): string {
  const ext = path.extname(out) || '.bin';
  return `gstack-render-${i}${ext}`;
}

function validateStepSizes(steps: RenderStep[]): string | null {
  for (const [i, step] of steps.entries()) {
    if (step.kind === 'pdf') continue;
    if (step.width !== undefined && (!Number.isFinite(step.width) || step.width <= 0)) {
      return `step ${i} width must be a positive number`;
    }
    if (step.height !== undefined) {
      if (!Number.isFinite(step.height) || step.height <= 0) return `step ${i} height must be a positive number`;
      if (step.width === undefined) return `step ${i} sets height without width (height requires width)`;
    }
  }
  return null;
}

export function buildRenderScript(url: string, spec: RenderSpec, bridgeNonce: string = randomBytes(8).toString('hex')): string {
  const sizeErr = validateStepSizes(spec.steps);
  if (sizeErr) throw new Error(sizeErr);
  const L: string[] = [];
  L.push(`const HOOK = ${JSON.stringify(HOOK)};`);
  L.push(`const __gstackBridge = async (fn) => { try { return await fn(); } catch (e) { const m = String(e && typeof e.message === "string" && e.message ? (e.name && !e.message.startsWith(e.name + ":") ? e.name + ": " + e.message : e.message) : e); if (/\\bopenTab\\s+is not (?:defined|a function)\\b|Can't find variable:\\s*openTab\\b|\\b_sendToTarget\\s+is not a function\\b|\\bBrowser protocol methods are private\\b/.test(m)) console.log(${JSON.stringify(`${BRIDGE_UNAVAILABLE_PREFIX} ${bridgeNonce} `)} + m.replace(/[\\r\\n]+/g, " ")); throw e; } };`);
  L.push(`const pg = await __gstackBridge(() => openTab("about:blank"));`);
  L.push(`try {`);
  L.push(`await __gstackBridge(() => pg._sendToTarget("Page.addScriptToEvaluateOnNewDocument", { source: HOOK }));`);
  // "load", not Aside's default "interactive" readiness: a 9MB single-file
  // bundle (lib/diagram-render) never satisfies the interactive heuristic and
  // times out at 30s, while `load` fires in ~0.5s. Readiness is then explicit
  // via waitFor (selector attached / expression truthy).
  L.push(`await pg.goto(${JSON.stringify(url)}, { waitUntil: "load", timeout: ${Math.min(90_000, spec.timeoutMs ?? DEFAULT_TIMEOUT_MS)} });`);
  const wait = spec.waitFor;
  if (wait?.selector) {
    L.push(`await pg.waitForSelector(${JSON.stringify(wait.selector)}, { state: "attached", timeout: ${wait.timeoutMs ?? DEFAULT_WAIT_MS} });`);
  }
  if (wait?.expression) {
    L.push(`{ const deadline = Date.now() + ${wait.timeoutMs ?? DEFAULT_WAIT_MS}; let ok = false; while (Date.now() < deadline) { try { ok = !!(await pg.evaluate((src) => (0, eval)(src), ${JSON.stringify(wait.expression)})); } catch (e) {} if (ok) break; await sleep(150); } if (!ok) throw new Error("waitFor expression never became truthy: " + ${JSON.stringify(wait.expression)}); }`);
  }
  // The device override is set when a sized step's size differs from the one in force and cleared before an un-sized step, so consecutive evals at one width pay one override, not one per step.
  let override: string | null = null;
  const sized = (step: Exclude<RenderStep, { kind: 'pdf' }>): string | null => (step.width ? JSON.stringify({ width: step.width, height: step.height ?? Math.round(step.width * DEFAULT_ASPECT), deviceScaleFactor: step.deviceScaleFactor ?? DEFAULT_DEVICE_SCALE, mobile: step.mobile ?? step.width <= MOBILE_MAX_WIDTH }) : null);
  const setOverride = (want: string | null) => {
    if (want === override) return;
    if (want) L.push(`await __gstackBridge(() => pg._sendToTarget("Emulation.setDeviceMetricsOverride", ${want})); await sleep(250);`);
    else L.push(`await __gstackBridge(() => pg._sendToTarget("Emulation.clearDeviceMetricsOverride", {}));`);
    override = want;
  };
  spec.steps.forEach((step, i) => {
    if (step.kind === 'pdf') {
      setOverride(null);
      const o = step.options ?? {};
      if (o.waitForPagedJs) {
        L.push(`{ const deadline = Date.now() + 3000; let ready = false; while (Date.now() < deadline) { try { ready = await pg.evaluate(() => !!window.__pagedjsAfterFired); } catch (e) {} if (ready) break; await sleep(150); } }`);
      }
      const cdp: Record<string, unknown> = {};
      for (const k of ['paperWidth', 'paperHeight', 'landscape', 'marginTop', 'marginRight', 'marginBottom', 'marginLeft', 'displayHeaderFooter', 'headerTemplate', 'footerTemplate', 'printBackground', 'preferCSSPageSize', 'generateTaggedPDF', 'generateDocumentOutline', 'pageRanges', 'scale'] as const) {
        if (o[k] !== undefined) cdp[k] = o[k];
      }
      L.push(`{ const r = await __gstackBridge(() => pg._sendToTarget("Page.printToPDF", ${JSON.stringify(cdp)})); console.log("ARTIFACT ${i} " + r.data); console.log("STEP_OK ${i}"); }`);
    } else if (step.kind === 'screenshot') {
      const shot: Record<string, unknown> = { fullPage: step.fullPage !== false };
      if (step.type) shot.type = step.type;
      if (step.quality !== undefined) shot.quality = step.quality;
      setOverride(sized(step));
      if (step.selector) {
        const sel: Record<string, unknown> = {};
        if (step.type) sel.type = step.type;
        L.push(`console.log("ARTIFACT ${i} " + Buffer.from(await pg.locator(${JSON.stringify(step.selector)}).screenshot(${JSON.stringify(sel)})).toString("base64"));`);
      } else {
        L.push(`console.log("ARTIFACT ${i} " + Buffer.from(await pg.screenshot(${JSON.stringify(shot)})).toString("base64"));`);
      }
      setOverride(null);
      L.push(`console.log("STEP_OK ${i}");`);
    } else {
      // eval: promises are awaited by evaluate; write or inline the result
      setOverride(sized(step));
      L.push(`{ const v = await pg.evaluate((src) => (0, eval)(src), ${JSON.stringify(step.expression)});`);
      if (step.out) {
        L.push(`  const b = typeof v === "string" && /^data:[^;]+;base64,[A-Za-z0-9+\\/=]*$/.test(v) ? v.slice(v.indexOf(",") + 1) : Buffer.from(typeof v === "string" ? v : JSON.stringify(v), "utf8").toString("base64");`);
        L.push(`  console.log("ARTIFACT ${i} " + b); console.log("STEP_OK ${i}"); }`);
      } else {
        const max = step.maxInline ?? DEFAULT_MAX_INLINE;
        // One base64 line: the value is page-controlled text, and a newline in it
        // must never be able to forge an ARTIFACT line or the sentinel below.
        L.push(`  const s = typeof v === "string" ? v : JSON.stringify(v); console.log("EVAL ${i} " + Buffer.from(String(s ?? "").slice(0, ${max}), "utf8").toString("base64")); console.log("STEP_OK ${i}"); }`);
      }
    }
  });
  setOverride(null);
  L.push(`console.log("PAGE_ERRORS=" + JSON.stringify(await pg.evaluate(() => window.__gstackErrs || [])));`);
  L.push(`} finally { try { await closeTab(pg); } catch {} }`);
  L.push(`console.log(${JSON.stringify(RENDER_SENTINEL)});`);
  return L.join('\n');
}

// ─── Loopback server ─────────────────────────────────────────────────────────

/**
 * Serve `root` on 127.0.0.1 for one render. The URL carries a per-render secret
 * as its first path segment: a local process that does not know it gets 404 for
 * everything, so the render window exposes nothing to neighbours on the box.
 * Containment is checked on the REAL path (symlinks are followed only when they
 * stay inside the root), and directories are never listed.
 */
export function serveDir(root: string, nonce: string = randomBytes(16).toString('hex')): { url: string; stop: () => void } {
  const realRoot = fs.realpathSync(root);
  const prefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  const inside = (p: string) => p === realRoot || p.startsWith(prefix);
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      let pathname: string;
      try { pathname = decodeURIComponent(new URL(req.url).pathname); } catch { return new Response('bad request', { status: 400 }); }
      if (!pathname.startsWith(`/${nonce}/`)) return new Response('not found', { status: 404 });
      pathname = pathname.slice(nonce.length + 1);
      const target = path.resolve(realRoot, '.' + pathname);
      if (!inside(target)) return new Response('forbidden', { status: 403 });
      let real: string;
      try { real = fs.realpathSync(target); } catch { return new Response('not found', { status: 404 }); }
      if (!inside(real)) return new Response('forbidden', { status: 403 });
      if (fs.statSync(real).isDirectory()) return new Response('not found', { status: 404 });
      return new Response(Bun.file(real));
    },
  });
  return { url: `http://127.0.0.1:${server.port}/${nonce}`, stop: () => server.stop(true) };
}

// ─── Async spawn (keeps the loopback server's event loop free) ────────────────

async function runProc(cmd: string, args: string[], timeoutMs: number, env?: Record<string, string | undefined>): Promise<{ code: number | null; stdout: string; stderr: string; error?: string }> {
  let child: Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
  try {
    child = Bun.spawn([cmd, ...args], { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', ...(env ? { env } : {}) });
  } catch (e) {
    return { code: null, stdout: '', stderr: '', error: (e as Error).message };
  }
  let timedOut = false;
  // Every timer is tracked and cleared on exit: a dangling one keeps the event
  // loop alive and a CLI with no explicit process.exit (gstack-render) would sit
  // for up to timeoutMs after printing its result.
  const timers: ReturnType<typeof setTimeout>[] = [];
  const after = (ms: number, fn: () => void) => { timers.push(setTimeout(fn, ms)); };
  const slackMs = processSlackMs();
  after(timeoutMs, () => { timedOut = true; try { child.kill(); } catch {} });
  // A child that ignores SIGTERM (a CLI blocked on its app) gets SIGKILL; a
  // grandchild holding the pipes open must not hang the render either.
  after(timeoutMs + slackMs / 2, () => { try { child.kill('SIGKILL'); } catch {} });
  const read = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const giveUp = new Promise<[string, string]>((resolve) => after(timeoutMs + slackMs, () => resolve(['', ''])));
  const [stdout, stderr] = await Promise.race([read, giveUp]);
  // Pipes at EOF means the child is exiting; wait for the exit code until the
  // SIGKILL above has had its turn. A flat 5s bound here once failed a CI render
  // whose fake had already written its artifact — under a 6-shard load the
  // reaper needed longer than that, and a null code reads as a failed command.
  const code = await Promise.race([child.exited, new Promise<null>((resolve) => after(timeoutMs + slackMs * 3 / 5, () => resolve(null)))]);
  for (const t of timers) clearTimeout(t);
  return { code, stdout, stderr, error: timedOut ? `timed out after ${timeoutMs}ms` : undefined };
}

// ─── Render: Aside ───────────────────────────────────────────────────────────

type AsideRenderOutcome = { result: RenderResult; bridgeUnavailable: boolean };

export async function renderWithAside(spec: RenderSpec): Promise<RenderResult> {
  const { result } = await asideRender(spec);
  return { ...result, engine: 'aside' };
}

/** What the engine opens: an http(s) `file` as it is, else the file served from its root over loopback. */
type PageTarget = { kind: 'url'; url: string } | { kind: 'file'; root: string; rel: string } | { kind: 'error'; error: string };

function pageTarget(spec: RenderSpec): PageTarget {
  if (/^https?:\/\//i.test(spec.file)) return { kind: 'url', url: spec.file };
  const file = path.resolve(spec.file);
  if (!fs.existsSync(file)) return { kind: 'error', error: `HTML file not found: ${file}` };
  const root = path.resolve(spec.serveRoot ?? path.dirname(file));
  const rel = path.relative(root, file);
  if (rel.startsWith('..')) return { kind: 'error', error: `file ${file} is outside serveRoot ${root}` };
  return { kind: 'file', root, rel };
}

/** Serve a file target for one render; an http(s) target needs no server. */
function openTarget(target: Exclude<PageTarget, { kind: 'error' }>): { url: string; stop: () => void } {
  if (target.kind === 'url') return { url: target.url, stop: () => {} };
  const srv = serveDir(target.root);
  return { url: `${srv.url}/${target.rel.split(path.sep).map(encodeURIComponent).join('/')}`, stop: srv.stop };
}

async function asideRender(spec: RenderSpec): Promise<AsideRenderOutcome> {
  const target = pageTarget(spec);
  if (target.kind === 'error') return { result: { ok: false, outputs: [], evals: {}, stdout: '', error: target.error }, bridgeUnavailable: false };
  const sizeErr = validateStepSizes(spec.steps);
  if (sizeErr) return { result: { ok: false, outputs: [], evals: {}, stdout: '', error: sizeErr }, bridgeUnavailable: false };

  const srv = openTarget(target);
  try {
    const bridgeNonce = randomBytes(8).toString('hex');
    const script = buildRenderScript(srv.url, spec, bridgeNonce);
    // Async spawn: a synchronous wait would block this event loop, and the
    // loopback server above runs on it — Page.navigate would then time out.
    const proc = await runProc('aside', ['repl', script], (spec.timeoutMs ?? DEFAULT_TIMEOUT_MS) + processSlackMs());
    const combined = proc.stdout && proc.stderr && !proc.stdout.endsWith('\n')
      ? `${proc.stdout}\n${proc.stderr}`
      : `${proc.stdout}${proc.stderr}`;
    const stdout = combined.replace(/\x1b\[[0-9;]*m/g, '');
    const evals: Record<number, string> = {};
    for (const m of stdout.matchAll(/^EVAL (\d+) ([A-Za-z0-9+/=]*)$/gm)) evals[Number(m[1])] = Buffer.from(m[2], 'base64').toString('utf8');

    if (proc.error) {
      return {
        result: { ok: false, outputs: [], evals, stdout, error: `aside repl did not run: ${proc.error}` },
        bridgeUnavailable: !/^timed out\b/.test(proc.error),
      };
    }
    if (!stdout.split('\n').some((l) => l.trim() === RENDER_SENTINEL)) {
      const lines = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
      const bridgePrefix = `${BRIDGE_UNAVAILABLE_PREFIX} ${bridgeNonce} `;
      const bridgeLine = lines.find((l) => l.startsWith(bridgePrefix));
      const bridgeDetail = bridgeLine ? bridgeLine.slice(bridgePrefix.length).trim() : '';
      const isControl = (l: string) => /^(?:ARTIFACT \d+ |EVAL \d+ |PAGE_ERRORS=|GSTACK_BRIDGE_UNAVAILABLE )/.test(l);
      const nonControl = lines.filter((l) => !isControl(l));
      const errLine = bridgeDetail
        || nonControl.find((l) => /^(\[error|Error:|\w*Error:)/.test(l))
        || nonControl.slice(-3).join(' | ');
      return {
        result: { ok: false, outputs: [], evals, stdout, error: `render script did not finish: ${errLine || 'no output'} (GSTACK_SKIP_ASIDE=1 forces gstack's own browser)` },
        bridgeUnavailable: bridgeDetail.length > 0,
      };
    }
    // Control lines are ours alone (every artifact and eval is one base64 token,
    // PAGE_ERRORS is one JSON line); still take the LAST line per step so nothing earlier wins.
    const artifacts: Record<number, string> = {};
    for (const m of stdout.matchAll(/^ARTIFACT (\d+) ([A-Za-z0-9+/=]*)$/gm)) artifacts[Number(m[1])] = m[2];

    const outputs: string[] = [];
    for (const [i, step] of spec.steps.entries()) {
      if (!('out' in step) || !step.out) continue;
      if (artifacts[i] === undefined) return { result: { ok: false, outputs, evals, stdout, error: `step ${i} produced no artifact (no ARTIFACT ${i} line)` }, bridgeUnavailable: false };
      fs.mkdirSync(path.dirname(path.resolve(step.out)), { recursive: true });
      fs.writeFileSync(step.out, Buffer.from(artifacts[i], 'base64'));
      outputs.push(step.out);
    }
    return { result: { ok: true, outputs, evals, stdout }, bridgeUnavailable: false };
  } finally {
    srv.stop();
  }
}

/** Where callers may stage HTML so the loopback server can reach it. */
export function renderTmpDir(): string {
  const dir = path.join(os.tmpdir(), 'gstack-render');
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  // Ours: a real directory we own. Anything else at the shared name (another
  // user's directory, a planted symlink) is never staged into — fall back to a
  // private mkdtemp so a neighbour on the box cannot swap files under a render.
  const ours = (): boolean => {
    try { const st = fs.lstatSync(dir); return st.isDirectory() && !st.isSymbolicLink() && (uid === undefined || st.uid === uid); } catch { return false; }
  };
  if (ours()) return dir;
  try { fs.mkdirSync(dir, { mode: 0o700 }); } catch { /* exists or unwritable — decided below */ }
  return ours() ? dir : fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-render-'));
}

// ─── Render: browse (gstack's own headless browser, the fallback) ────────────

/** Roots that may hold browse/dist/browse or the browse/bin/find-browse shim. */
const BROWSE_ROOTS = [
  path.resolve(import.meta.dir, '..'),                    // repo checkout: lib/ → root
  path.resolve(path.dirname(process.execPath), '../..'),  // compiled make-pdf/dist/pdf → root (repo and global install alike)
  path.join(os.homedir(), '.claude/skills/gstack'),
];
/** The daemon only reads/writes under its safe dirs; /tmp is always one of them. */
export const SAFE_TMP_DIR = process.platform === 'win32' ? os.tmpdir() : '/tmp';
/** Expressions longer than this route through `browse eval <file>` instead of `browse js <expr>` to stay below Windows' 32,767-char CreateProcess (and 8,191-char .cmd) argv limits. */
export const MAX_INLINE_JS_CHARS = 4_000;

/** A regular, executable file — probing .exe/.cmd/.bat on Windows, where X_OK degrades to an existence check. */
function executable(p: string): string | null {
  for (const c of process.platform === 'win32' ? [p, `${p}.exe`, `${p}.cmd`, `${p}.bat`] : [p]) {
    try {
      if (fs.statSync(c).isFile()) { fs.accessSync(c, fs.constants.X_OK); return c; }
    } catch { /* next candidate */ }
  }
  return null;
}

/**
 * Locate gstack's own browse binary: $GSTACK_BROWSE_BIN → $BROWSE_BIN →
 * <root>/browse/dist/browse → <root>/browse/bin/find-browse (per root, repo
 * then install) → `browse` on PATH. Null when nothing resolves. A PATH
 * `browse` that resolves to a file with another name is skipped: Debian and
 * Ubuntu ship /usr/bin/browse as a link to xdg-open, which is not gstack's.
 */
export function resolveBrowseBin(env: NodeJS.ProcessEnv = process.env, roots: string[] = BROWSE_ROOTS): string | null {
  const PATH = env.PATH ?? env.Path ?? '';
  const override = (env.GSTACK_BROWSE_BIN ?? env.BROWSE_BIN ?? '').trim().replace(/^"(.*)"$/, '$1');
  if (override) {
    const found = path.isAbsolute(override) ? executable(override) : Bun.which(override, { PATH });
    if (found) return found;
  }
  for (const root of roots) {
    const built = executable(path.join(root, 'browse/dist/browse'));
    if (built) return built;
    const shim = executable(path.join(root, 'browse/bin/find-browse'));
    if (!shim) continue;
    const r = spawnSync(shim, [], { encoding: 'utf8', timeout: 10_000 });
    const found = r.status === 0 ? executable((r.stdout ?? '').trim()) : null;
    if (found) return found;
  }
  const onPath = Bun.which('browse', { PATH });
  if (!onPath) return null;
  try {
    return path.basename(fs.realpathSync(onPath)).replace(/\.(exe|cmd|bat)$/i, '') === 'browse' ? onPath : null;
  } catch {
    return null;
  }
}

/** PdfStepOptions (CDP, inches) → the browse `pdf --from-file` payload (Playwright shapes, string lengths). */
export function browsePdfPayload(o: PdfStepOptions, output: string): Record<string, unknown> {
  const p: Record<string, unknown> = { output };
  let [w, h] = [o.paperWidth, o.paperHeight];
  if (o.landscape) [w, h] = [h ?? 11, w ?? 8.5]; // browse has no landscape flag: swap (Letter when unset)
  if (w !== undefined && h !== undefined) { p.width = `${w}in`; p.height = `${h}in`; }
  for (const k of ['marginTop', 'marginRight', 'marginBottom', 'marginLeft'] as const) {
    if (o[k] !== undefined) p[k] = `${o[k]}in`;
  }
  if (o.displayHeaderFooter) {
    p.headerTemplate = o.headerTemplate ?? '<div></div>';
    p.footerTemplate = o.footerTemplate ?? '<div></div>';
  }
  if (o.generateTaggedPDF) p.tagged = true;
  if (o.generateDocumentOutline) p.outline = true;
  if (o.printBackground) p.printBackground = true;
  if (o.preferCSSPageSize) p.preferCSSPageSize = true;
  if (o.waitForPagedJs) p.toc = true;
  return p;
}

type ScreenshotStep = Extract<RenderStep, { kind: 'screenshot' }>;

/** Screenshot step → browse `screenshot` args (the path's extension picks png/jpeg). */
export function browseScreenshotArgs(step: ScreenshotStep, output: string): string[] {
  const args = ['screenshot'];
  if (step.fullPage === false) args.push('--viewport');
  if (step.selector) args.push('--selector', step.selector);
  args.push(output);
  return args;
}

function screenshotName(i: number, step: ScreenshotStep): string {
  const ext = step.type === 'jpeg' ? '.jpg' : step.type === 'png' ? '.png' : (path.extname(step.out) || '.png');
  return `gstack-render-${i}${ext}`;
}

/**
 * Run a RenderSpec through the browse daemon. Same loopback server as the
 * Aside path, one CLI call per action, artifacts staged under /tmp and copied
 * to the caller's paths. The tab is closed in a finally; the daemon stays up.
 */
/** The checkout's bin/gstack-browser-ensure next to a browse/dist/browse binary; it installs gstack's Chromium on first use. */
function browserEnsureBin(bin: string): string | null {
  const root = /^(.*)[\\/]browse[\\/]dist[\\/]browse(?:\.exe)?$/.exec(bin)?.[1];
  const ensure = root ? path.join(root, 'bin', 'gstack-browser-ensure') : null;
  return ensure && fs.existsSync(ensure) ? ensure : null;
}

type BrowseRunner = { deadline: number; browseEnv: Record<string, string | undefined>; run: (args: string[]) => Promise<string> };

/** browse CLI calls sharing one deadline. A failed call throws its most useful line, plus Chromium's own "No usable sandbox" line when the launch hit one. */
function browseRunner(bin: string, log: string[], timeoutMs: number, strict = false): BrowseRunner {
  const browseEnv = { ...process.env, BROWSE_SESSION: '' };
  const b: BrowseRunner = {
    deadline: Date.now() + timeoutMs,
    browseEnv,
    run: async (args) => {
      if (strict && Date.now() >= b.deadline) throw new Error(`browse ${args[0]} not started: the time limit of ${timeoutMs}ms is over`);
      const r = await runProc(bin, args, Math.max(1_000, Math.min(120_000, b.deadline - Date.now())), b.browseEnv);
      log.push(`$ browse ${args.join(' ').slice(0, 300)}\n${r.stdout}${r.stderr}`.trim());
      if (r.error || r.code !== 0) {
        const lines = (r.stderr || r.stdout || r.error || '').split('\n').map((l) => l.trim()).filter(Boolean);
        const first = lines.find((l) => /Executable doesn't exist/.test(l)) ?? lines.find((l) => !/^\[browse\] (Starting server|Server failed to start)/.test(l) && !/^[\u2554\u2551\u255a]/.test(l)) ?? lines[0] ?? '';
        if (/JS execution blocked/.test(`${r.stderr}${r.stdout}`)) {
          // After `$B cookie-import` the daemon refuses page JS on every other
          // origin, 127.0.0.1 included; a local-HTML render cannot proceed in it.
          throw new Error(`browse ${args[0]} refused: the daemon has imported cookies and blocks page JS on other origins (127.0.0.1 included) — restart it ($B stop) before rendering local HTML, or open Aside`);
        }
        const fatal = lines.find((l) => l.includes('No usable sandbox'));
        throw new Error(`browse ${args[0]} failed: ${first}${fatal && fatal !== first ? `\n${fatal}` : ''}`);
      }
      return r.stdout;
    },
  };
  return b;
}

/**
 * Open a tab, which starts the daemon and gstack's Chromium on first use.
 * A cold daemon can answer "Unable to connect" once while it comes up, so that
 * is retried once after a short pause; a missing Chromium is installed once
 * with gstack-browser-ensure, and the install time does not count against the
 * deadline.
 */
async function openBrowseTab(bin: string, b: BrowseRunner, log: string[]): Promise<number> {
  const openTab = async () => (await b.run(['newtab', '--json'])).match(/\{[^\n]*"tabId"[^\n]*\}/)?.[0];
  let opened: string | undefined;
  try {
    opened = await openTab();
  } catch (e) {
    const message = (e as Error).message;
    const ensure = /Executable doesn't exist/.test(message) ? browserEnsureBin(bin) : null;
    if (ensure) {
      log.push('newtab: Chromium is not installed — running gstack-browser-ensure once');
      const installStart = Date.now();
      const installed = await runProc('bash', [ensure, '--quiet'], 600_000, b.browseEnv);
      b.deadline += Date.now() - installStart;
      const last = installed.stdout.trim().split('\n').at(-1) ?? '';
      log.push(`${ensure} --quiet\n${installed.stdout}${installed.stderr}`.trim());
      if (installed.error || installed.code !== 0) throw new Error(`${message} (gstack-browser-ensure: ${last || installed.error || `exit ${installed.code}`})`);
      opened = await openTab();
    } else {
      if (!/Unable to connect/.test(message)) throw e;
      log.push('newtab: daemon not up yet — retrying once');
      await Bun.sleep(1_500);
      opened = await openTab();
    }
  }
  const tab = opened ? JSON.parse(opened).tabId : undefined;
  if (typeof tab !== 'number') throw new Error('browse newtab --json returned no tabId');
  return tab;
}

/** The cheapest real launch of gstack's browser, for design-build preflight: open one tab, then close it. Null when it opened, else why it did not. */
export async function launchBrowse(bin: string): Promise<string | null> {
  const log: string[] = [];
  const b = browseRunner(bin, log, DEFAULT_TIMEOUT_MS);
  try {
    const tab = await openBrowseTab(bin, b, log);
    await runProc(bin, ['closetab', String(tab)], 15_000, b.browseEnv);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

export async function renderWithBrowse(spec: RenderSpec, bin: string | null = resolveBrowseBin()): Promise<RenderResult> {
  const outputs: string[] = [];
  const evals: Record<number, string> = {};
  const log: string[] = [];
  const fail = (error: string): RenderResult => ({ ok: false, engine: 'browse', outputs, evals, stdout: log.join('\n'), error });
  if (!bin) return fail(`${NO_BROWSER}: ${NO_BROWSER_HELP}`);
  const target = pageTarget(spec);
  if (target.kind === 'error') return fail(target.error);
  const sizeErr = validateStepSizes(spec.steps);
  if (sizeErr) return fail(sizeErr);

  const b = browseRunner(bin, log, spec.timeoutMs ?? DEFAULT_TIMEOUT_MS, spec.strictTimeout);
  const run = b.run;
  const copyOut = (src: string, out: string, i: number) => {
    if (!fs.existsSync(src)) throw new Error(`step ${i} produced no artifact (${src})`);
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.copyFileSync(src, out);
    outputs.push(out);
  };

  let work: string | undefined;
  let srv: { url: string; stop: () => void } | undefined;
  let tab: number | undefined;
  let result: RenderResult | undefined;
  try {
    const workDir = fs.mkdtempSync(path.join(SAFE_TMP_DIR, 'gstack-render-browse-'));
    work = workDir;
    srv = openTarget(target);
    tab = await openBrowseTab(bin, b, log);
    const T = ['--tab-id', String(tab)];
    let evalSeq = 0;
    const js = async (expr: string, extra: string[] = []) => {
      if (expr.length <= MAX_INLINE_JS_CHARS) {
        return (await run(['js', expr, ...extra, ...T])).replace(/\n$/, '');
      }
      const scriptFile = path.join(workDir, `eval-${evalSeq++}.js`);
      try {
        fs.writeFileSync(scriptFile, expr, 'utf8');
        return (await run(['eval', scriptFile, ...extra, ...T])).replace(/\n$/, '');
      } finally {
        try {
          fs.rmSync(scriptFile, { force: true, maxRetries: 3 });
        } catch (cleanupErr) {
          log.push(`eval script cleanup deferred: ${(cleanupErr as Error).message}`);
        }
      }
    };
    // Poll until truthy. A throw inside the page (e.g. `window.later.ok` before
    // `later` exists) is "not yet", exactly as the Aside script treats it —
    // never a render failure. `run` still throws when the daemon itself refuses.
    const until = async (expr: string, what: string, timeoutMs: number) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        if ((await js(`(() => { try { return !!(${expr}); } catch (e) { return false; } })()`)) === 'true') return;
        await Bun.sleep(150);
      }
      throw new Error(`${what} (waited ${timeoutMs}ms)`);
    };

    await run(['goto', srv.url, ...T]);
    // Best-effort: once `$B cookie-import` has run, the daemon blocks `js` on
    // every other origin (127.0.0.1 included). pdf/screenshot/`js --out` steps
    // must still run; a waitFor or eval step that is genuinely blocked fails
    // below with the daemon's own message.
    const bestEffortJs = async (expr: string, what: string) => { try { return await js(expr); } catch (e) { log.push(`${what} unavailable: ${(e as Error).message}`); return null; } };
    // Known divergence from the Aside path: the daemon exposes no
    // pre-navigation hook, so errors logged during load are not captured here.
    await bestEffortJs(HOOK, 'console hook');
    const wait = spec.waitFor;
    if (wait?.selector) await until(`document.querySelector(${JSON.stringify(wait.selector)})`, `waitFor selector never attached: ${wait.selector}`, wait.timeoutMs ?? DEFAULT_WAIT_MS);
    if (wait?.expression) await until(wait.expression, `waitFor expression never became truthy: ${wait.expression}`, wait.timeoutMs ?? DEFAULT_WAIT_MS);

    // The viewport is set when a sized step's size differs from the one in force and reset to the daemon's default before an un-sized step, so consecutive evals at one width pay one `viewport` spawn, not two per step.
    let vp: string | null = null;
    const viewport = async (want: string | null) => {
      if (want === vp) return;
      await run(['viewport', want ?? '1280x720', ...T]);
      vp = want;
    };
    for (const [i, step] of spec.steps.entries()) {
      if (step.kind === 'pdf') {
        await viewport(null);
        const tmp = path.join(work, artifactName(i, step.out));
        const payload = path.join(work, `pdf-${i}.json`);
        fs.writeFileSync(payload, JSON.stringify(browsePdfPayload(step.options ?? {}, tmp)));
        await run(['pdf', '--from-file', payload, ...T]);
        copyOut(tmp, step.out, i);
      } else if (step.kind === 'screenshot') {
        const tmp = path.join(work, screenshotName(i, step));
        if (step.width) {
          const args = [`${step.width}x${step.height ?? Math.round(step.width * DEFAULT_ASPECT)}`];
          // `--scale` recreates the daemon's browser context (and is refused in
          // headed mode), so it is passed only when the caller asked for it; the
          // 2x default stays Aside-only (see the header's "not mirrored" list).
          if (step.deviceScaleFactor) args.push('--scale', String(step.deviceScaleFactor));
          await run(['viewport', ...args, ...T]);
          vp = args[0];
        } else await viewport(null);
        await run([...browseScreenshotArgs(step, tmp), ...T]);
        copyOut(tmp, step.out, i);
        // Aside clears its device override after each shot; restore the daemon's
        // default so a later un-sized screenshot is not taken at this width.
        if (step.width) await viewport(null);
      } else {
        await viewport(step.width ? `${step.width}x${step.height ?? Math.round(step.width * DEFAULT_ASPECT)}` : null);
        if (step.out) {
          const tmp = path.join(work, artifactName(i, step.out));
          await js(step.expression, ['--out', tmp]); // the daemon decodes data: URLs to bytes itself
          copyOut(tmp, step.out, i);
        } else {
          evals[i] = (await js(step.expression)).slice(0, step.maxInline ?? DEFAULT_MAX_INLINE);
        }
      }
    }
    await viewport(null);
    const errs = await bestEffortJs('JSON.stringify(window.__gstackErrs || [])', 'PAGE_ERRORS');
    if (errs !== null) log.push(`PAGE_ERRORS=${errs}`);
    return (result = { ok: true, engine: 'browse', outputs, evals, stdout: log.join('\n') });
  } catch (e) {
    return (result = fail((e as Error).message));
  } finally {
    if (tab !== undefined) await runProc(bin, ['closetab', String(tab)], 15_000, b.browseEnv);
    srv?.stop();
    if (work) {
      try {
        fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
      } catch (cleanupErr) {
        log.push(`workDir cleanup failed: ${(cleanupErr as Error).message}`);
        if (result) result.stdout = log.join('\n');
      }
    }
  }
}

// ─── Engine choice ───────────────────────────────────────────────────────────

export const NO_BROWSER = 'no browser available';
/** Recovery advice for a missing browser. Aside ships only for macOS, so other platforms get only the bundled-browser remedies. */
export function noBrowserHelp(platform: NodeJS.Platform = process.platform): string {
  const aside = platform === 'darwin' ? 'open the Aside app (macOS 15+, aside.com), or ' : '';
  return `${aside}run ./setup in the gstack repo to build gstack's own headless browser (or point GSTACK_BROWSE_BIN at a browse binary)`;
}
export const NO_BROWSER_HELP = noBrowserHelp();

export type EngineChoice =
  | { engine: 'aside'; version: string }
  | { engine: 'browse'; bin: string }
  | { engine: null; probe: Extract<AsideProbe, { ok: false }>; error: string };

let chosen: EngineChoice | undefined;

/** Aside when it answers, else gstack's own browser, else neither. Cached per process (the Aside probe is a round-trip). */
export function pickEngine(fresh = false, deps: { probe?: () => AsideProbe; resolveBin?: () => string | null } = {}): EngineChoice {
  if (chosen && !fresh) return chosen;
  const probe = (deps.probe ?? probeAside)();
  if (probe.ok) return (chosen = { engine: 'aside', version: probe.version });
  const bin = (deps.resolveBin ?? resolveBrowseBin)();
  if (bin) return (chosen = { engine: 'browse', bin });
  return (chosen = { engine: null, probe, error: `${NO_BROWSER}: ${NO_BROWSER_HELP} (${probe.reason}: ${probe.detail})` });
}

/**
 * Render through whichever browser is available; `error` starts with NO_BROWSER
 * when neither is. If Aside was chosen but its process could not run (the app
 * quit mid-job, the CLI hung past its budget), the same spec is retried once on
 * gstack's own browser when that is built, and the choice sticks for the rest
 * of the process. A script-level failure (the page itself) is NOT retried.
 */
export async function render(spec: RenderSpec, deps: { resolveBin?: () => string | null } = {}): Promise<RenderResult> {
  const c = pickEngine();
  if (c.engine === 'aside') {
    const { result, bridgeUnavailable } = await asideRender(spec);
    const r: RenderResult = { ...result, engine: 'aside' };
    // Retry on gstack's own browser only when Aside could not START (spawn error,
    // not a timeout) or a host bridge call wrapped in __gstackBridge emitted the
    // per-run nonce-authenticated bridgeUnavailable signal. Page/navigation/eval
    // errors never set bridgeUnavailable.
    if (!r.ok && bridgeUnavailable) {
      const bin = (deps.resolveBin ?? resolveBrowseBin)();
      if (bin) {
        chosen = { engine: 'browse', bin };
        const fb = await renderWithBrowse(spec, bin);
        return { ...fb, stdout: `[aside unavailable mid-run: ${r.error}] retried on gstack's own browser\n${fb.stdout}` };
      }
      const detail = r.error ?? 'Aside unavailable mid-run';
      const error = `${NO_BROWSER}: ${NO_BROWSER_HELP} (ASIDE_NOT_RUNNING: ${detail})`;
      chosen = { engine: null, probe: { ok: false, reason: 'ASIDE_NOT_RUNNING', detail }, error };
      return { ok: false, outputs: [], evals: r.evals, stdout: r.stdout, error };
    }
    return r;
  }
  if (c.engine === 'browse') return renderWithBrowse(spec, c.bin);
  return { ok: false, outputs: [], evals: {}, stdout: '', error: c.error };
}
