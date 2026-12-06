/**
 * Browser-backed site measurement for gstack-design-measure: drives gstack's
 * existing browser layer (Aside first on macOS when running, else gstack's
 * bundled browse daemon via lib/aside-render.ts) — no external Chrome finder,
 * no npx, no outbound fetch.
 *
 * Clean-room TypeScript port of ibelick/skills (skills/extract-taste/measure.mjs
 * at aa3806d9, MIT, Copyright (c) 2026 Julien Thibeaut; see NOTICE.md and
 * licenses/MIT-ibelick.txt).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import sharp from 'sharp';
import {
  probeAside, resolveBrowseBin, NO_BROWSER, NO_BROWSER_HELP, SAFE_TMP_DIR,
  type AsideProbe, type EngineChoice,
} from './aside-render';
import {
  diffHoverStyles, formatDigestMarkdown, redactUrlForArtifact, sanitizeHoverStyles,
  sanitizeHoverTargets, sanitizePageText, sanitizeSiteDigest,
  type HoverCapture, type HoverStyleSnapshot, type HoverTargetMeta, type SiteDigest,
} from './design-measure-digest';
import {
  assertNotSymlink, cropPngRegion, ensureSafeOutputDir, MAX_INPUT_PIXELS,
  sliceFullPagePng, validateSafePath,
} from './design-measure-image';
import {
  buildCleanupHoverTagsScript, buildConsentDismissScript, buildDigestBrowserScript,
  buildReadHoverStateScript, buildSelectHoverTargetsScript,
} from './design-measure-scripts';

export const MEASURE_SENTINEL = 'GSTACK_MEASURE_OK';
const DEFAULT_TIMEOUT_MS = 120_000;
const ASIDE_SLACK_MS = 5_000;
const CLEANUP_TIMEOUT_MS = 10_000;
const DESKTOP_W = 1440;
const DESKTOP_H = 900;
const MOBILE_W = 390;
const MOBILE_H = 844;
const MAX_DESKTOP_SLICES = 8;
const MAX_MOBILE_SLICES = 2;

export interface MeasureSiteOptions {
  dismissConsent?: boolean;
  mobile?: boolean;
  hover?: boolean;
  timeoutMs?: number;
  settleMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface MeasureSiteResult {
  ok: boolean;
  engine?: 'aside' | 'browse';
  outDir: string;
  digest?: SiteDigest;
  digestJsonPath?: string;
  digestMdPath?: string;
  markdown?: string;
  consentAction?: string;
  desktopSlices: string[];
  phoneSlices: string[];
  hovers: HoverCapture[];
  warnings: string[];
  error?: string;
}

export interface ProcResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

export interface MeasureSiteDeps {
  probeAside?: () => AsideProbe;
  resolveBrowseBin?: () => string | null;
  runAside?: (script: string, timeoutMs: number) => Promise<ProcResult>;
  runBrowse?: (bin: string, args: string[], timeoutMs: number, env: Record<string, string | undefined>) => Promise<ProcResult>;
}

/** Validate a site URL: only http(s) without control chars or embedded credentials. */
export function validateSiteUrl(raw: string): string {
  if (!raw || typeof raw !== 'string') throw new Error('Site URL is required.');
  if (/[\x00-\x1f\x7f]/.test(raw)) throw new Error('Site URL contains control characters.');
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Invalid site URL: ' + raw);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Unsupported URL protocol "' + parsed.protocol + '". Only http:// and https:// URLs are supported.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Site URL must not embed credentials.');
  }
  return parsed.href;
}

/** Check whether a committed navigation URL stayed on the authorized origin (allowing www. apex alias on same scheme/port). */
export function isAuthorizedOrigin(requestedUrl: string, committedUrl: string): boolean {
  try {
    const req = new URL(requestedUrl);
    const got = new URL(committedUrl);
    if (req.protocol !== got.protocol) return false;
    if (req.port !== got.port) return false;
    const normHost = (h: string) => h.toLowerCase().replace(/^www\./, '');
    return normHost(req.hostname) === normHost(got.hostname);
  } catch {
    return false;
  }
}

/** Validate an output directory path without creating it yet. */
export function validateOutputDir(raw: string): string {
  const resolved = validateSafePath(raw, 'Output directory');
  try {
    const lst = fs.lstatSync(resolved);
    if (lst.isSymbolicLink()) throw new Error('Output directory must not be a symbolic link: ' + resolved);
    if (!lst.isDirectory()) throw new Error('Output path exists and is not a directory: ' + resolved);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  return resolved;
}

function writePrivateFile(filePath: string, data: string | Buffer): void {
  assertNotSymlink(filePath);
  if (typeof data === 'string') fs.writeFileSync(filePath, data, { encoding: 'utf8', mode: 0o600 });
  else fs.writeFileSync(filePath, data, { mode: 0o600 });
  try { fs.chmodSync(filePath, 0o600); } catch {}
}

function isPublicOnly(env: NodeJS.ProcessEnv): boolean {
  const v = (env.BROWSE_PUBLIC_ONLY ?? '').trim().toLowerCase();
  return v !== '' && v !== '0' && v !== 'false' && v !== 'off';
}

/** Select gstack's browser engine: Aside when running (unless BROWSE_PUBLIC_ONLY), else bundled browse. */
export function selectMeasureEngine(
  deps: Pick<MeasureSiteDeps, 'probeAside' | 'resolveBrowseBin'> = {},
  env: NodeJS.ProcessEnv = process.env,
): EngineChoice {
  const resolveBin = deps.resolveBrowseBin ?? (() => resolveBrowseBin(env));
  if (isPublicOnly(env)) {
    const bin = resolveBin();
    if (bin) return { engine: 'browse', bin };
    const probe: Extract<AsideProbe, { ok: false }> = {
      ok: false, reason: 'NEEDS_ASIDE', detail: 'Aside skipped because BROWSE_PUBLIC_ONLY is set',
    };
    return { engine: null, probe, error: NO_BROWSER + ': ' + NO_BROWSER_HELP + ' (BROWSE_PUBLIC_ONLY skipped Aside)' };
  }
  const probe = (deps.probeAside ?? (() => probeAside()))();
  if (probe.ok) return { engine: 'aside', version: probe.version };
  const bin = resolveBin();
  if (bin) return { engine: 'browse', bin };
  return { engine: null, probe, error: NO_BROWSER + ': ' + NO_BROWSER_HELP + ' (' + probe.reason + ': ' + probe.detail + ')' };
}

async function runProcess(
  cmd: string,
  args: string[],
  timeoutMs: number,
  env: Record<string, string | undefined> = process.env,
): Promise<ProcResult> {
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn([cmd, ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env });
  } catch (err) {
    return { code: null, stdout: '', stderr: '', error: (err as Error).message };
  }
  let timedOut = false;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const after = (ms: number, fn: () => void) => { timers.push(setTimeout(fn, ms)); };
  after(timeoutMs, () => { timedOut = true; try { child.kill(); } catch {} });
  after(timeoutMs + 2500, () => { try { child.kill('SIGKILL'); } catch {} });
  const read = Promise.all([new Response(child.stdout as ReadableStream).text(), new Response(child.stderr as ReadableStream).text()]);
  const giveUp = new Promise<[string, string]>((resolve) => after(timeoutMs + 5000, () => resolve(['', ''])));
  const [stdout, stderr] = await Promise.race([read, giveUp]);
  const code = await Promise.race([child.exited, new Promise<null>((resolve) => after(timeoutMs + 3500, () => resolve(null)))]);
  for (const t of timers) clearTimeout(t);
  return { code, stdout, stderr, error: timedOut ? 'timed out after ' + timeoutMs + 'ms' : undefined };
}

/** Unwrap `(() => { ... })()` into a direct arrow function so Aside passes a real JS function (CSP-safe). */
function asEvaluateFn(iife: string): string {
  const trimmed = iife.trim();
  if (trimmed.startsWith('(') && trimmed.endsWith(')()')) return trimmed.slice(1, -3);
  return "() => (" + trimmed + ")";
}

/** Build the single self-contained `aside repl` script for site measurement. */
export function buildAsideMeasureScript(url: string, opts: MeasureSiteOptions = {}): string {
  const settle = opts.settleMs ?? 1200;
  const dismiss = opts.dismissConsent !== false;
  const doHover = opts.hover !== false;
  const doMobile = opts.mobile !== false;
  const originCheck = [
    'const assertSameOrigin = (reqUrl, gotUrl) => {',
    '  const a = new URL(reqUrl), b = new URL(gotUrl);',
    "  const nh = (h) => h.toLowerCase().replace(/^www\\./, '');",
    '  if (a.protocol !== b.protocol || a.port !== b.port || nh(a.hostname) !== nh(b.hostname)) {',
    '    console.log("MEASURE_ORIGIN_REDIRECT " + Buffer.from(a.origin + " -> " + b.origin, "utf8").toString("base64"));',
    '    throw new Error("Redirected across origins: " + a.origin + " -> " + b.origin);',
    '  }',
    '};',
  ].join('\n');
  const body: string[] = [
    '  pg = await openTab("about:blank");',
    '  await pg._sendToTarget("Emulation.setDeviceMetricsOverride", { width: ' + DESKTOP_W + ', height: ' + DESKTOP_H + ', deviceScaleFactor: 1, mobile: false });',
    '  await pg.goto(' + JSON.stringify(url) + ', { waitUntil: "load", timeout: 30000 });',
    '  assertSameOrigin(' + JSON.stringify(url) + ', pg.url());',
    '  await pg.evaluate(() => document.fonts ? document.fonts.ready.catch(() => {}) : null); await sleep(' + settle + ');',
  ];
  if (dismiss) {
    body.push('  { const c = await pg.evaluate(' + asEvaluateFn(buildConsentDismissScript()) + '); if (c) { console.log("MEASURE_CONSENT " + Buffer.from(String(c), "utf8").toString("base64")); await sleep(200); } }');
  }
  body.push('  console.log("MEASURE_ARTIFACT desktop " + Buffer.from(await pg.screenshot({ type: "png", fullPage: true })).toString("base64"));');
  if (doHover) {
    body.push([
      '  {',
      '    const rawTargets = await pg.evaluate(' + asEvaluateFn(buildSelectHoverTargetsScript()) + ');',
      '    const targets = JSON.parse(rawTargets || "[]").slice(0, 4);',
      '    const hoverMeta = [];',
      '    const readStyle = (idx) => { const el = document.querySelector(\'[data-gstack-measure-hover="\' + idx + \'"]\'); if (!el) return "null"; const cs = getComputedStyle(el); return JSON.stringify({ color: cs.color || "", backgroundColor: cs.backgroundColor || "", borderColor: cs.borderTopColor || "", boxShadow: cs.boxShadow || "none", transform: cs.transform || "none", opacity: cs.opacity || "1", outlineColor: cs.outlineColor || "", textDecoration: cs.textDecorationLine || cs.textDecoration || "none" }); };',
      '    for (let i = 0; i < targets.length; i++) {',
      '      const t = targets[i]; const ord = i + 1;',
      '      if (!t || !Number.isInteger(t.index) || t.index < 1 || t.index > 4 || !t.rect) continue;',
      '      try {',
      '        const pad = 24; const cx = Math.max(0, t.rect.x - pad), cy = Math.max(0, t.rect.y - pad);',
      '        const clip = { x: cx, y: cy, width: Math.max(1, Math.min(' + DESKTOP_W + ' - cx, t.rect.w + pad * 2)), height: Math.max(1, Math.min(' + DESKTOP_H + ' - cy, t.rect.h + pad * 2)) };',
      '        await pg._sendToTarget("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 }); await sleep(250);',
      '        const restStyles = JSON.parse(await pg.evaluate(readStyle, t.index));',
      '        console.log("MEASURE_ARTIFACT hover-" + ord + "-rest " + Buffer.from(await pg.screenshot({ type: "png", clip })).toString("base64"));',
      '        await pg._sendToTarget("Input.dispatchMouseEvent", { type: "mouseMoved", x: t.rect.x + t.rect.w / 2, y: t.rect.y + t.rect.h / 2 }); await sleep(450);',
      '        const hoverStyles = JSON.parse(await pg.evaluate(readStyle, t.index));',
      '        console.log("MEASURE_ARTIFACT hover-" + ord + "-hover " + Buffer.from(await pg.screenshot({ type: "png", clip })).toString("base64"));',
      '        hoverMeta.push({ ...t, index: ord, restStyles, hoverStyles });',
      '      } catch {}',
      '    }',
      '    await pg._sendToTarget("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 });',
      '    await pg.evaluate(' + asEvaluateFn(buildCleanupHoverTagsScript()) + ');',
      '    console.log("MEASURE_HOVER_META " + Buffer.from(JSON.stringify(hoverMeta), "utf8").toString("base64"));',
      '  }',
    ].join('\n'));
  }
  body.push('  { const dj = await pg.evaluate(' + asEvaluateFn(buildDigestBrowserScript()) + '); console.log("MEASURE_DIGEST " + Buffer.from(String(dj), "utf8").toString("base64")); }');
  if (doMobile) {
    body.push('  await pg._sendToTarget("Emulation.setDeviceMetricsOverride", { width: ' + MOBILE_W + ', height: ' + MOBILE_H + ', deviceScaleFactor: 2, mobile: true });');
    body.push('  await pg.goto(' + JSON.stringify(url) + ', { waitUntil: "load", timeout: 30000 });');
    body.push('  assertSameOrigin(' + JSON.stringify(url) + ', pg.url());');
    body.push('  await pg.evaluate(() => document.fonts ? document.fonts.ready.catch(() => {}) : null); await sleep(' + Math.min(settle, 1000) + ');');
    body.push('  console.log("MEASURE_ARTIFACT phone " + Buffer.from(await pg.screenshot({ type: "png", fullPage: true })).toString("base64"));');
  }
  body.push('  console.log(' + JSON.stringify(MEASURE_SENTINEL) + ');');
  return [
    'const sleep = (ms) => new Promise((r) => setTimeout(r, ms));',
    originCheck,
    'let pg;',
    'try {',
    ...body,
    '} finally {',
    '  if (pg) {',
    '    await pg._sendToTarget("Emulation.clearDeviceMetricsOverride", {}).catch(() => {});',
    '    await closeTab(pg).catch(() => {});',
    '  }',
    '}',
  ].join('\n');
}

export interface ParsedAsideMeasure {
  ok: boolean;
  consentAction?: string;
  digest?: SiteDigest;
  artifacts: Map<string, Buffer>;
  hoverMeta: (HoverTargetMeta & { restStyles: HoverStyleSnapshot | null; hoverStyles: HoverStyleSnapshot | null })[];
  error?: string;
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

function extractAsideDiagnostic(stdout: string, stderr: string): string {
  const combined = stripAnsi(stdout + '\n' + stderr);
  const redirect = combined.match(/^MEASURE_ORIGIN_REDIRECT ([A-Za-z0-9+/=]+)$/m);
  if (redirect) {
    return 'Redirected across origins: ' + sanitizePageText(Buffer.from(redirect[1], 'base64').toString('utf8'), 160);
  }
  const lines = combined.split('\n').map((l) => l.trim()).filter(Boolean);
  const errLine = lines.find((l) => /^\[error\b|TypeError:|ReferenceError:|Error:|openTab is not defined|_sendToTarget/.test(l));
  if (errLine) return sanitizePageText(errLine, 260);
  return 'Aside measurement script did not complete.';
}

/** Parse base64 artifacts, digest JSON, and hover metadata from an Aside script's output. */
export function parseAsideMeasureOutput(stdout: string, stderr = ''): ParsedAsideMeasure {
  const artifacts = new Map<string, Buffer>();
  let consentAction: string | undefined;
  let digest: SiteDigest | undefined;
  let hoverMeta: ParsedAsideMeasure['hoverMeta'] = [];
  let sawSentinel = false;
  const cleanStdout = stripAnsi(stdout);
  for (const line of cleanStdout.split('\n')) {
    if (line.trim() === MEASURE_SENTINEL) { sawSentinel = true; continue; }
    const art = line.match(/^MEASURE_ARTIFACT ([a-z0-9-]+) ([A-Za-z0-9+/=]+)$/);
    if (art) { artifacts.set(art[1], Buffer.from(art[2], 'base64')); continue; }
    const dig = line.match(/^MEASURE_DIGEST ([A-Za-z0-9+/=]+)$/);
    if (dig) {
      try {
        const parsedObj = JSON.parse(Buffer.from(dig[1], 'base64').toString('utf8')) as unknown;
        digest = sanitizeSiteDigest(parsedObj);
      } catch (e) {
        return { ok: false, artifacts, hoverMeta, error: 'Failed to parse digest JSON: ' + (e as Error).message };
      }
      continue;
    }
    const hm = line.match(/^MEASURE_HOVER_META ([A-Za-z0-9+/=]+)$/);
    if (hm) {
      try {
        const rawArr = JSON.parse(Buffer.from(hm[1], 'base64').toString('utf8')) as unknown;
        const safeTargets = sanitizeHoverTargets(rawArr);
        if (Array.isArray(rawArr)) {
          hoverMeta = safeTargets.map((t) => {
            const match = rawArr.find((x) => x && typeof x === "object" && (x as Record<string, unknown>).index === t.index) as Record<string, unknown> | undefined;
            return { ...t, restStyles: sanitizeHoverStyles(match?.restStyles), hoverStyles: sanitizeHoverStyles(match?.hoverStyles) };
          });
        }
      } catch {}
      continue;
    }
    const cm = line.match(/^MEASURE_CONSENT ([A-Za-z0-9+/=]+)$/);
    if (cm) consentAction = sanitizePageText(Buffer.from(cm[1], 'base64').toString('utf8'), 80);
  }
  if (!sawSentinel) return { ok: false, artifacts, hoverMeta, error: extractAsideDiagnostic(stdout, stderr) };
  if (!digest) return { ok: false, artifacts, hoverMeta, error: 'Aside measurement produced no digest.' };
  return { ok: true, consentAction, digest, artifacts, hoverMeta };
}

async function cropViewportHover(buf: Buffer, outPath: string, rect: { x: number; y: number; w: number; h: number }): Promise<string | null> {
  const meta = await sharp(buf, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
  const pxScale = meta.width && DESKTOP_W > 0 ? meta.width / DESKTOP_W : 1;
  return cropPngRegion(buf, outPath, rect, 24, pxScale);
}

async function sliceViewportPng(buf: Buffer, outDir: string, prefix: string, vpW: number, vpH: number, maxSlices: number): Promise<string[]> {
  const meta = await sharp(buf, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
  const pxScale = meta.width && vpW > 0 ? Math.max(1, Math.round(meta.width / vpW)) : 1;
  const { files } = await sliceFullPagePng(buf, outDir, prefix, vpH * pxScale, maxSlices);
  return files;
}

function finalizeDigestOutputs(
  outDir: string,
  digest: SiteDigest,
  hovers: HoverCapture[],
): { digestJsonPath: string; digestMdPath: string; markdown: string } {
  ensureSafeOutputDir(outDir, true);
  digest.hovers = hovers;
  const digestJsonPath = path.join(outDir, 'digest.json');
  const digestMdPath = path.join(outDir, 'digest.md');
  const markdown = formatDigestMarkdown(digest);
  writePrivateFile(digestJsonPath, JSON.stringify(digest, null, 2) + '\n');
  writePrivateFile(digestMdPath, markdown);
  return { digestJsonPath, digestMdPath, markdown };
}

export async function measureSiteWithAside(
  url: string,
  outDir: string,
  opts: MeasureSiteOptions = {},
  deps: MeasureSiteDeps = {},
): Promise<MeasureSiteResult> {
  const warnings: string[] = [];
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const script = buildAsideMeasureScript(url, opts);
  const run = deps.runAside ?? ((src, ms) => runProcess('aside', ['repl', src], ms));
  const proc = await run(script, timeoutMs + ASIDE_SLACK_MS);
  if (proc.error || proc.code !== 0) {
    return {
      ok: false, engine: 'aside', outDir, desktopSlices: [], phoneSlices: [], hovers: [], warnings,
      error: 'aside repl failed: ' + (proc.error || extractAsideDiagnostic(proc.stdout, proc.stderr) || 'exit ' + proc.code),
    };
  }
  const parsed = parseAsideMeasureOutput(proc.stdout, proc.stderr);
  if (!parsed.ok || !parsed.digest) {
    return { ok: false, engine: 'aside', outDir, desktopSlices: [], phoneSlices: [], hovers: [], warnings, error: parsed.error };
  }
  ensureSafeOutputDir(outDir, true);
  const desktopBuf = parsed.artifacts.get('desktop');
  const desktopSlices = desktopBuf ? await sliceViewportPng(desktopBuf, outDir, 'desktop', DESKTOP_W, DESKTOP_H, MAX_DESKTOP_SLICES) : [];
  const phoneBuf = parsed.artifacts.get('phone');
  const phoneSlices = phoneBuf ? await sliceViewportPng(phoneBuf, outDir, 'phone', MOBILE_W, MOBILE_H, MAX_MOBILE_SLICES) : [];

  const hovers: HoverCapture[] = [];
  for (let i = 0; i < parsed.hoverMeta.length && i < 4; i++) {
    const h = parsed.hoverMeta[i];
    const ord = i + 1;
    const restBuf = parsed.artifacts.get('hover-' + h.index + '-rest');
    const hoverBuf = parsed.artifacts.get('hover-' + h.index + '-hover');
    const restPath = restBuf ? path.join(outDir, 'hover-' + ord + '-rest.png') : null;
    const hoverPath = hoverBuf ? path.join(outDir, 'hover-' + ord + '-hover.png') : null;
    if (restPath && restBuf) writePrivateFile(restPath, restBuf);
    if (hoverPath && hoverBuf) writePrivateFile(hoverPath, hoverBuf);
    hovers.push({
      index: ord,
      tag: sanitizePageText(h.tag, 24),
      label: sanitizePageText(h.label, 40),
      transition: sanitizePageText(h.transition, 100),
      restPath,
      hoverPath,
      restStyles: h.restStyles,
      hoverStyles: h.hoverStyles,
      changes: diffHoverStyles(h.restStyles, h.hoverStyles),
    });
  }
  const { digestJsonPath, digestMdPath, markdown } = finalizeDigestOutputs(outDir, parsed.digest, hovers);
  return {
    ok: true, engine: 'aside', outDir, digest: parsed.digest, digestJsonPath, digestMdPath, markdown,
    consentAction: parsed.consentAction, desktopSlices, phoneSlices, hovers, warnings,
  };
}

async function captureBrowseSlices(
  call: (args: string[]) => Promise<string>,
  tabArgs: string[],
  work: string,
  outDir: string,
  prefix: string,
  vpH: number,
  maxSlices: number,
): Promise<string[]> {
  const rawH = await call(['js', 'Math.max(document.documentElement.scrollHeight || 0, document.body ? document.body.scrollHeight : 0, window.innerHeight || ' + vpH + ')', ...tabArgs]).catch(() => String(vpH));
  const pageH = Math.max(vpH, Math.min(32_000, parseInt(rawH, 10) || vpH));
  const count = Math.min(maxSlices, Math.max(1, Math.ceil(pageH / vpH)));
  const files: string[] = [];
  for (let i = 0; i < count; i++) {
    await call(['js', 'window.scrollTo(0, ' + (i * vpH) + '); "ok"', ...tabArgs]);
    const tmpPng = path.join(work, prefix + '-' + (i + 1) + '.png');
    await call(['screenshot', tmpPng, '--viewport', ...tabArgs]);
    if (fs.existsSync(tmpPng)) {
      const dst = path.join(outDir, prefix + '-' + (i + 1) + '.png');
      writePrivateFile(dst, fs.readFileSync(tmpPng));
      files.push(dst);
    }
  }
  await call(['js', 'window.scrollTo(0, 0); "ok"', ...tabArgs]).catch(() => {});
  return files;
}

async function captureBrowseHovers(
  call: (args: string[]) => Promise<string>,
  boundedSleep: (ms: number) => Promise<void>,
  tabArgs: string[],
  work: string,
  outDir: string,
  warnings: string[],
): Promise<HoverCapture[]> {
  const hovers: HoverCapture[] = [];
  const selFile = path.join(work, 'select-hover.js');
  fs.writeFileSync(selFile, buildSelectHoverTargetsScript(), 'utf8');
  let targets: HoverTargetMeta[] = [];
  try { targets = sanitizeHoverTargets(JSON.parse((await call(['eval', selFile, ...tabArgs])) || '[]')); } catch { warnings.push('hover target discovery skipped'); }
  for (let i = 0; i < targets.length && i < 4; i++) {
    const t = targets[i];
    const ord = i + 1;
    try {
      await call(['hover', 'body', ...tabArgs]).catch(() => {});
      await boundedSleep(150);
      const restStyles = sanitizeHoverStyles(JSON.parse(await call(['js', buildReadHoverStateScript(t.index), ...tabArgs])));
      const restVp = path.join(work, 'hover-' + ord + '-rest.png');
      await call(['screenshot', restVp, '--viewport', ...tabArgs]);
      const restPath = fs.existsSync(restVp) ? await cropViewportHover(fs.readFileSync(restVp), path.join(outDir, 'hover-' + ord + '-rest.png'), t.rect) : null;

      await call(['hover', '[data-gstack-measure-hover="' + t.index + '"]', ...tabArgs]);
      await boundedSleep(350);
      const hoverStyles = sanitizeHoverStyles(JSON.parse(await call(['js', buildReadHoverStateScript(t.index), ...tabArgs])));
      const hoverVp = path.join(work, 'hover-' + ord + '-hover.png');
      await call(['screenshot', hoverVp, '--viewport', ...tabArgs]);
      const hoverPath = fs.existsSync(hoverVp) ? await cropViewportHover(fs.readFileSync(hoverVp), path.join(outDir, 'hover-' + ord + '-hover.png'), t.rect) : null;

      hovers.push({
        index: ord, tag: t.tag, label: t.label, transition: t.transition,
        restPath, hoverPath, restStyles, hoverStyles,
        changes: diffHoverStyles(restStyles, hoverStyles),
      });
    } catch (err) {
      warnings.push('hover target #' + ord + ' ("' + sanitizePageText(t.label, 30) + '") skipped: ' + (err as Error).message);
    }
  }
  await call(['js', buildCleanupHoverTagsScript(), ...tabArgs]).catch(() => {});
  return hovers;
}

export async function measureSiteWithBrowse(
  url: string,
  outDir: string,
  bin: string,
  opts: MeasureSiteOptions = {},
  deps: MeasureSiteDeps = {},
): Promise<MeasureSiteResult> {
  const warnings: string[] = [];
  const desktopSlices: string[] = [];
  const phoneSlices: string[] = [];
  let hovers: HoverCapture[] = [];
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const browseEnv = { ...(opts.env ?? process.env), BROWSE_SESSION: '' };
  const execBrowse = deps.runBrowse ?? ((b, args, ms, env) => runProcess(b, args, ms, env));
  const remainingMs = (): number => {
    const rem = deadline - Date.now();
    if (rem <= 0) throw new Error('Site measurement timed out after ' + timeoutMs + 'ms');
    return rem;
  };
  const boundedSleep = async (ms: number): Promise<void> => {
    if (ms <= 0) return;
    const rem = remainingMs();
    await Bun.sleep(Math.min(ms, rem));
    remainingMs();
  };
  const call = async (args: string[]): Promise<string> => {
    const rem = Math.min(60_000, remainingMs());
    const r = await execBrowse(bin, args, rem, browseEnv);
    if (r.error || r.code !== 0) {
      throw new Error('browse ' + args[0] + ' failed: ' + (r.stderr || r.stdout || r.error || 'exit ' + r.code).trim().slice(0, 300));
    }
    return r.stdout.trim();
  };
  const verifyOrigin = async (tabArgs: string[]): Promise<void> => {
    const got = (await call(['js', 'location.href', ...tabArgs])).trim();
    if (!isAuthorizedOrigin(url, got)) {
      throw new Error('Redirected across origins: ' + redactUrlForArtifact(url) + ' -> ' + redactUrlForArtifact(got));
    }
  };

  let work: string | undefined;
  let tabId: number | undefined;
  let consentAction: string | undefined;
  try {
    work = fs.mkdtempSync(path.join(SAFE_TMP_DIR, 'gstack-measure-browse-'));
    const opened = (await call(['newtab', '--json'])).match(/\{[^\n]*"tabId"[^\n]*\}/)?.[0];
    tabId = opened ? (JSON.parse(opened) as { tabId?: number }).tabId : undefined;
    if (typeof tabId !== 'number') throw new Error('browse newtab --json returned no tabId');
    const T = ['--tab-id', String(tabId)];

    await call(['viewport', DESKTOP_W + 'x' + DESKTOP_H, ...T]);
    await call(['goto', url, ...T]);
    await verifyOrigin(T);
    await call(['js', 'document.fonts ? document.fonts.ready.then(() => "ok") : "ok"', ...T]).catch(() => {});
    await boundedSleep(Math.min(opts.settleMs ?? 500, 3000));

    if (opts.dismissConsent !== false) {
      const consentFile = path.join(work, 'consent.js');
      fs.writeFileSync(consentFile, buildConsentDismissScript(), 'utf8');
      const hit = sanitizePageText(await call(['eval', consentFile, ...T]).catch(() => ''), 80);
      if (hit) { consentAction = hit; await boundedSleep(150); }
    }

    ensureSafeOutputDir(outDir, true);
    desktopSlices.push(...(await captureBrowseSlices(call, T, work, outDir, 'desktop', DESKTOP_H, MAX_DESKTOP_SLICES)));
    if (opts.hover !== false) hovers = await captureBrowseHovers(call, boundedSleep, T, work, outDir, warnings);

    const digestScriptFile = path.join(work, 'digest.js');
    const digestOutFile = path.join(work, 'digest-raw.json');
    fs.writeFileSync(digestScriptFile, buildDigestBrowserScript(), 'utf8');
    await call(['eval', digestScriptFile, '--out', digestOutFile, '--raw', ...T]);
    if (!fs.existsSync(digestOutFile)) throw new Error('browse digest evaluation produced no output');
    const digest = sanitizeSiteDigest(JSON.parse(fs.readFileSync(digestOutFile, 'utf8')) as unknown);

    if (opts.mobile !== false) {
      await call(['viewport', MOBILE_W + 'x' + MOBILE_H, ...T]);
      await call(['goto', url, ...T]);
      await verifyOrigin(T);
      await boundedSleep(Math.min(opts.settleMs ?? 500, 1500));
      phoneSlices.push(...(await captureBrowseSlices(call, T, work, outDir, 'phone', MOBILE_H, MAX_MOBILE_SLICES)));
    }

    const { digestJsonPath, digestMdPath, markdown } = finalizeDigestOutputs(outDir, digest, hovers);
    return {
      ok: true, engine: 'browse', outDir, digest, digestJsonPath, digestMdPath, markdown,
      consentAction, desktopSlices, phoneSlices, hovers, warnings,
    };
  } catch (err) {
    return {
      ok: false, engine: 'browse', outDir, desktopSlices, phoneSlices, hovers, warnings,
      error: (err as Error).message,
    };
  } finally {
    if (tabId !== undefined) {
      await execBrowse(bin, ['viewport', 'auto', '--tab-id', String(tabId)], CLEANUP_TIMEOUT_MS, browseEnv).catch(() => {});
      await execBrowse(bin, ['closetab', String(tabId)], CLEANUP_TIMEOUT_MS, browseEnv).catch(() => {});
    }
    if (work) fs.rmSync(work, { recursive: true, force: true });
  }
}

/** Measure a live http(s) site through gstack's browser layer (Aside first, browse fallback). */
export async function measureSite(
  rawUrl: string,
  rawOutDir: string,
  opts: MeasureSiteOptions = {},
  deps: MeasureSiteDeps = {},
): Promise<MeasureSiteResult> {
  const url = validateSiteUrl(rawUrl);
  const outDir = validateOutputDir(rawOutDir);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const choice = selectMeasureEngine(deps, opts.env ?? process.env);
  if (!choice.engine) {
    return {
      ok: false, outDir, desktopSlices: [], phoneSlices: [], hovers: [], warnings: [],
      error: choice.error,
    };
  }
  if (choice.engine === 'aside') {
    const res = await measureSiteWithAside(url, outDir, { ...opts, timeoutMs }, deps);
    if (!res.ok && /^aside repl failed: (?!timed out)|_sendToTarget|openTab is not defined/.test(res.error ?? '')) {
      const fallbackBin = (deps.resolveBrowseBin ?? (() => resolveBrowseBin(opts.env ?? process.env)))();
      const remaining = deadline - Date.now();
      if (fallbackBin && remaining > 0) {
        const fb = await measureSiteWithBrowse(url, outDir, fallbackBin, { ...opts, timeoutMs: remaining }, deps);
        fb.warnings.unshift('Aside unavailable (' + res.error + '); fell back to gstack browse');
        return fb;
      }
    }
    return res;
  }
  return measureSiteWithBrowse(url, outDir, choice.bin, { ...opts, timeoutMs }, deps);
}
