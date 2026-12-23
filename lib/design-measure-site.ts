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
import * as crypto from 'node:crypto';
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
  cropPngRegion, ensureSafeOutputDir, MAX_INPUT_PIXELS,
  validateSafePath, writeAtomicFile,
} from './design-measure-image';
import {
  buildAsideMeasureScript, buildCleanupHoverTagsScript, buildConsentDismissScript,
  buildDigestBrowserScript, buildReadHoverStateScript, buildSelectHoverTargetsScript,
  clampSettleMs, DESKTOP_H, DESKTOP_W, MAX_DESKTOP_SLICES, MAX_MOBILE_SLICES,
  MEASURE_SENTINEL, MOBILE_H, MOBILE_W,
} from './design-measure-scripts';

export { buildAsideMeasureScript, MEASURE_SENTINEL };
const DEFAULT_TIMEOUT_MS = 120_000;
const ASIDE_SLACK_MS = 5_000;
const CLEANUP_TIMEOUT_MS = 10_000;

export type MeasureEnginePreference = 'auto' | 'aside' | 'browse';

export interface MeasureSiteOptions {
  dismissConsent?: boolean;
  mobile?: boolean;
  hover?: boolean;
  timeoutMs?: number;
  settleMs?: number;
  engine?: MeasureEnginePreference;
  browseBin?: string;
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
  writeAtomicFile(filePath, data, 0o600);
}

function validateTimeoutMs(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(raw) || raw <= 0) {
    throw new Error('--timeout must be a positive number of milliseconds.');
  }
  return Math.round(raw);
}

function isPublicOnly(env: NodeJS.ProcessEnv): boolean {
  const v = (env.BROWSE_PUBLIC_ONLY ?? '').trim().toLowerCase();
  return v !== '' && v !== '0' && v !== 'false' && v !== 'off';
}

function redactUrlsInDiagnostic(raw: string): string {
  return raw.replace(/https?:\/\/[^\s"'<>()\]]+/gi, (match) => redactUrlForArtifact(match));
}

const MAX_HOVER_CAPTURES = 4;

function hasExistingMeasureManifest(outDir: string): boolean {
  const manifestPath = path.join(outDir, 'digest.json');
  try {
    const lst = fs.lstatSync(manifestPath);
    if (!lst.isFile() || lst.isSymbolicLink()) return false;
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    return typeof raw === 'object' && raw !== null && typeof raw.url === 'string' && typeof raw.viewport === 'number' && Array.isArray(raw.hovers);
  } catch {
    return false;
  }
}

function isOwnedBoundedCaptureName(name: string): boolean {
  const desktop = /^desktop-([1-9]\d*)\.png$/.exec(name);
  if (desktop) return Number(desktop[1]) <= MAX_DESKTOP_SLICES;
  const phone = /^phone-([1-9]\d*)\.png$/.exec(name);
  if (phone) return Number(phone[1]) <= MAX_MOBILE_SLICES;
  const hover = /^hover-([1-9]\d*)-(?:rest|hover)\.png$/.exec(name);
  if (hover) return Number(hover[1]) <= MAX_HOVER_CAPTURES;
  return false;
}

function pruneStaleSiteArtifacts(outDir: string, keepNames: Set<string>): void {
  let entries: string[];
  try { entries = fs.readdirSync(outDir); } catch { return; }
  for (const name of entries) {
    if (keepNames.has(name) || !isOwnedBoundedCaptureName(name)) continue;
    const p = path.join(outDir, name);
    try {
      const lst = fs.lstatSync(p);
      if (lst.isFile() && !lst.isSymbolicLink()) fs.unlinkSync(p);
    } catch {}
  }
}

function resolveExplicitBrowseBin(rawBin: string, skipFsCheck: boolean, platform: NodeJS.Platform = process.platform): string | null {
  const resolved = validateSafePath(rawBin, 'Browse binary');
  if (skipFsCheck) return resolved;
  const candidates = platform === 'win32' ? [resolved, resolved + '.exe', resolved + '.cmd', resolved + '.bat'] : [resolved];
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {}
  }
  return null;
}

/** Select gstack's browser engine honoring explicit --engine, BROWSE_PUBLIC_ONLY, and Aside-first defaults. */
export function selectMeasureEngine(
  deps: Pick<MeasureSiteDeps, 'probeAside' | 'resolveBrowseBin' | 'runBrowse'> = {},
  env: NodeJS.ProcessEnv = process.env,
  opts: Pick<MeasureSiteOptions, 'engine' | 'browseBin'> = {},
): EngineChoice {
  const pref = opts.engine ?? 'auto';
  const resolveBin = () =>
    opts.browseBin
      ? resolveExplicitBrowseBin(opts.browseBin, Boolean(deps.runBrowse))
      : (deps.resolveBrowseBin ?? (() => resolveBrowseBin(env)))();

  if (pref === 'browse') {
    const bin = resolveBin();
    if (bin) return { engine: 'browse', bin };
    const probe: Extract<AsideProbe, { ok: false }> = {
      ok: false, reason: 'NEEDS_ASIDE', detail: 'Headless browse engine requested (--engine browse), Aside skipped',
    };
    return { engine: null, probe, error: NO_BROWSER + ': ' + NO_BROWSER_HELP + ' (--engine browse requested, browse binary not found)' };
  }
  if (isPublicOnly(env)) {
    if (pref === 'aside') {
      const probe: Extract<AsideProbe, { ok: false }> = {
        ok: false, reason: 'NEEDS_ASIDE', detail: 'Aside refused because BROWSE_PUBLIC_ONLY is set',
      };
      return { engine: null, probe, error: NO_BROWSER + ': Aside disabled by BROWSE_PUBLIC_ONLY.' };
    }
    const bin = resolveBin();
    if (bin) return { engine: 'browse', bin };
    const probe: Extract<AsideProbe, { ok: false }> = {
      ok: false, reason: 'NEEDS_ASIDE', detail: 'Aside skipped because BROWSE_PUBLIC_ONLY is set',
    };
    return { engine: null, probe, error: NO_BROWSER + ': ' + NO_BROWSER_HELP + ' (BROWSE_PUBLIC_ONLY skipped Aside)' };
  }
  const probe = (deps.probeAside ?? (() => probeAside()))();
  if (probe.ok) return { engine: 'aside', version: probe.version };
  if (pref === 'aside') {
    return { engine: null, probe, error: 'Aside engine requested (--engine aside) but unavailable (' + probe.reason + ': ' + probe.detail + ')' };
  }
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

export interface ParsedAsideMeasure {
  ok: boolean;
  consentAction?: string;
  digest?: SiteDigest;
  artifacts: Map<string, Buffer>;
  hoverMeta: (HoverTargetMeta & { restStyles: HoverStyleSnapshot | null; hoverStyles: HoverStyleSnapshot | null })[];
  hoverWarnings: string[];
  error?: string;
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

const ASIDE_API_UNAVAILABLE_RE = /\bopenTab is not defined\b|\b_sendToTarget\s+is not a function\b|\bsetViewportSize\s+is not a function\b|\bBrowser protocol methods are private\b/;
const ASIDE_TIMEOUT_RE = /\bTimeoutError\b|timed out|\bTimeout\s+\d+\s*ms\s+exceeded\b/i;

function stripDiagnosticUrls(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>()\]]+/gi, '');
}

function isAsideTimeout(text: string): boolean {
  return ASIDE_TIMEOUT_RE.test(stripDiagnosticUrls(text));
}

function matchesAsideApiUnavailable(text: string): boolean {
  const stripped = stripDiagnosticUrls(text);
  if (ASIDE_TIMEOUT_RE.test(stripped)) return false;
  return ASIDE_API_UNAVAILABLE_RE.test(stripped);
}

function extractAsideDiagnostic(stdout: string, stderr: string): string {
  const combined = stripAnsi(stdout + '\n' + stderr);
  const redirect = combined.match(/^MEASURE_ORIGIN_REDIRECT ([A-Za-z0-9+/=]+)$/m);
  if (redirect) {
    return 'Redirected across origins: ' + sanitizePageText(Buffer.from(redirect[1], 'base64').toString('utf8'), 160);
  }
  const lines = combined.split('\n').map((l) => l.trim()).filter(Boolean);
  const nonControl = lines.filter((l) => !/^MEASURE_/.test(l));
  const hasTimeout = isAsideTimeout(nonControl.join('\n'));
  const errLine = hasTimeout
    ? (nonControl.find((l) => isAsideTimeout(l)) ?? nonControl.find((l) => /^\[error\b|TypeError:|ReferenceError:|Error:/.test(l)))
    : (nonControl.find((l) => matchesAsideApiUnavailable(l)) ?? nonControl.find((l) => /^\[error\b|TypeError:|ReferenceError:|Error:/.test(l)));
  if (errLine) return sanitizePageText(redactUrlsInDiagnostic(errLine), 260);
  return 'Aside measurement script did not complete.';
}

/** Parse length-checked base64 artifacts, digest JSON, and hover metadata from an Aside script's output. */
export function parseAsideMeasureOutput(stdout: string, stderr = ''): ParsedAsideMeasure {
  const artifacts = new Map<string, Buffer>();
  const hoverWarnings: string[] = [];
  let consentAction: string | undefined;
  let digest: SiteDigest | undefined;
  let hoverMeta: ParsedAsideMeasure['hoverMeta'] = [];
  let sawSentinel = false;
  const cleanStdout = stripAnsi(stdout);
  for (const line of cleanStdout.split('\n')) {
    if (line.trim() === MEASURE_SENTINEL) { sawSentinel = true; continue; }
    const art = line.match(/^MEASURE_ARTIFACT ([a-z0-9-]+) (\d+) ([A-Za-z0-9+/=]+)$/);
    if (art) {
      const expectedBytes = Number(art[2]);
      const buf = Buffer.from(art[3], 'base64');
      if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0 || buf.length !== expectedBytes) {
        return { ok: false, artifacts, hoverMeta, hoverWarnings, error: 'Truncated Aside artifact "' + art[1] + '" (expected ' + expectedBytes + ' bytes, got ' + buf.length + ').' };
      }
      artifacts.set(art[1], buf);
      continue;
    }
    if (line.startsWith('MEASURE_ARTIFACT ')) {
      return { ok: false, artifacts, hoverMeta, hoverWarnings, error: 'Malformed Aside artifact line.' };
    }
    const dig = line.match(/^MEASURE_DIGEST ([A-Za-z0-9+/=]+)$/);
    if (dig) {
      try {
        const parsedObj = JSON.parse(Buffer.from(dig[1], 'base64').toString('utf8')) as unknown;
        digest = sanitizeSiteDigest(parsedObj);
      } catch (e) {
        return { ok: false, artifacts, hoverMeta, hoverWarnings, error: 'Failed to parse digest JSON: ' + (e as Error).message };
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
            const match = rawArr.find((x) => x && typeof x === 'object' && (x as Record<string, unknown>).index === t.index) as Record<string, unknown> | undefined;
            return { ...t, restStyles: sanitizeHoverStyles(match?.restStyles), hoverStyles: sanitizeHoverStyles(match?.hoverStyles) };
          });
        }
      } catch {}
      continue;
    }
    const he = line.match(/^MEASURE_HOVER_ERR ([A-Za-z0-9+/=]+)$/);
    if (he) { hoverWarnings.push(sanitizePageText(Buffer.from(he[1], 'base64').toString('utf8'), 180)); continue; }
    const cm = line.match(/^MEASURE_CONSENT ([A-Za-z0-9+/=]+)$/);
    if (cm) consentAction = sanitizePageText(Buffer.from(cm[1], 'base64').toString('utf8'), 80);
  }
  if (!sawSentinel) return { ok: false, artifacts, hoverMeta, hoverWarnings, error: extractAsideDiagnostic(stdout, stderr) };
  if (!digest) return { ok: false, artifacts, hoverMeta, hoverWarnings, error: 'Aside measurement produced no digest.' };
  return { ok: true, consentAction, digest, artifacts, hoverMeta, hoverWarnings };
}

async function cropViewportHover(buf: Buffer, outPath: string, rect: { x: number; y: number; w: number; h: number }): Promise<string | null> {
  const meta = await sharp(buf, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
  const pxScale = meta.width && DESKTOP_W > 0 ? meta.width / DESKTOP_W : 1;
  return cropPngRegion(buf, outPath, rect, 24, pxScale);
}

function collectNumberedArtifacts(artifacts: Map<string, Buffer>, prefix: string, maxSlices: number): { index: number; buf: Buffer }[] {
  const out: { index: number; buf: Buffer }[] = [];
  for (let i = 1; i <= maxSlices; i++) {
    const buf = artifacts.get(prefix + '-' + i);
    if (buf && buf.length > 0) out.push({ index: i, buf });
  }
  return out;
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
  const timeoutMs = validateTimeoutMs(opts.timeoutMs);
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
  warnings.push(...parsed.hoverWarnings);
  if (!parsed.ok || !parsed.digest) {
    return { ok: false, engine: 'aside', outDir, desktopSlices: [], phoneSlices: [], hovers: [], warnings, error: parsed.error };
  }
  if (!isAuthorizedOrigin(url, parsed.digest.url)) {
    return {
      ok: false, engine: 'aside', outDir, desktopSlices: [], phoneSlices: [], hovers: [], warnings,
      error: 'Redirected across origins: ' + redactUrlForArtifact(url) + ' -> ' + redactUrlForArtifact(parsed.digest.url),
    };
  }
  const desktopArts = collectNumberedArtifacts(parsed.artifacts, 'desktop', MAX_DESKTOP_SLICES);
  if (desktopArts.length === 0) {
    return {
      ok: false, engine: 'aside', outDir, desktopSlices: [], phoneSlices: [], hovers: [], warnings,
      error: 'Aside measurement missing required desktop screenshot artifact.',
    };
  }
  const phoneArts = opts.mobile !== false ? collectNumberedArtifacts(parsed.artifacts, 'phone', MAX_MOBILE_SLICES) : [];
  if (opts.mobile !== false && phoneArts.length === 0) {
    return {
      ok: false, engine: 'aside', outDir, desktopSlices: [], phoneSlices: [], hovers: [], warnings,
      error: 'Aside measurement missing required phone screenshot artifact.',
    };
  }
  ensureSafeOutputDir(outDir, true);
  const hadPriorManifest = hasExistingMeasureManifest(outDir);
  const writtenNames = new Set<string>();
  const desktopSlices = desktopArts.map((a) => {
    const name = 'desktop-' + a.index + '.png';
    const p = path.join(outDir, name);
    writePrivateFile(p, a.buf);
    writtenNames.add(name);
    return p;
  });
  const phoneSlices = phoneArts.map((a) => {
    const name = 'phone-' + a.index + '.png';
    const p = path.join(outDir, name);
    writePrivateFile(p, a.buf);
    writtenNames.add(name);
    return p;
  });

  const hovers: HoverCapture[] = [];
  for (let i = 0; i < parsed.hoverMeta.length && i < MAX_HOVER_CAPTURES; i++) {
    const h = parsed.hoverMeta[i];
    const ord = i + 1;
    const restBuf = parsed.artifacts.get('hover-' + h.index + '-rest');
    const hoverBuf = parsed.artifacts.get('hover-' + h.index + '-hover');
    const restName = 'hover-' + ord + '-rest.png';
    const hoverName = 'hover-' + ord + '-hover.png';
    const restPath = restBuf ? path.join(outDir, restName) : null;
    const hoverPath = hoverBuf ? path.join(outDir, hoverName) : null;
    if (restPath && restBuf) { writePrivateFile(restPath, restBuf); writtenNames.add(restName); }
    if (hoverPath && hoverBuf) { writePrivateFile(hoverPath, hoverBuf); writtenNames.add(hoverName); }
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
  if (hadPriorManifest) pruneStaleSiteArtifacts(outDir, writtenNames);
  return {
    ok: true, engine: 'aside', outDir, digest: parsed.digest, digestJsonPath, digestMdPath, markdown,
    consentAction: parsed.consentAction, desktopSlices, phoneSlices, hovers, warnings,
  };
}

interface StagedFile {
  name: string;
  srcPath: string;
}

async function captureBrowseSlices(
  call: (args: string[]) => Promise<string>,
  verifyOrigin: () => Promise<void>,
  tabArgs: string[],
  work: string,
  prefix: string,
  vpH: number,
  maxSlices: number,
): Promise<StagedFile[]> {
  const rawH = await call(['js', 'Math.max(document.documentElement.scrollHeight || 0, document.body ? document.body.scrollHeight : 0, window.innerHeight || ' + vpH + ')', ...tabArgs]).catch(() => String(vpH));
  const pageH = Math.max(vpH, Math.min(32_000, parseInt(rawH, 10) || vpH));
  const count = Math.min(maxSlices, Math.max(1, Math.ceil(pageH / vpH)));
  const staged: StagedFile[] = [];
  for (let i = 0; i < count; i++) {
    await call(['js', 'window.scrollTo({ top: ' + (i * vpH) + ', left: 0, behavior: "instant" }); "ok"', ...tabArgs]);
    await verifyOrigin();
    const name = prefix + '-' + (i + 1) + '.png';
    const tmpPng = path.join(work, name);
    await call(['screenshot', tmpPng, '--viewport', ...tabArgs]);
    await verifyOrigin();
    if (fs.existsSync(tmpPng)) staged.push({ name, srcPath: tmpPng });
  }
  await call(['js', 'window.scrollTo({ top: 0, left: 0, behavior: "instant" }); "ok"', ...tabArgs]).catch(() => {});
  return staged;
}

async function captureBrowseHovers(
  call: (args: string[]) => Promise<string>,
  verifyOrigin: () => Promise<void>,
  boundedSleep: (ms: number) => Promise<void>,
  tabArgs: string[],
  work: string,
  warnings: string[],
): Promise<{ hovers: HoverCapture[]; stagedHovers: StagedFile[] }> {
  const hovers: HoverCapture[] = [];
  const stagedHovers: StagedFile[] = [];
  const stageDir = path.join(work, 'staged-hovers');
  ensureSafeOutputDir(stageDir, true);
  const selFile = path.join(work, 'select-hover.js');
  fs.writeFileSync(selFile, buildSelectHoverTargetsScript(), 'utf8');
  let targets: HoverTargetMeta[] = [];
  try { targets = sanitizeHoverTargets(JSON.parse((await call(['eval', selFile, ...tabArgs])) || '[]')); } catch { warnings.push('hover target discovery skipped'); }
  for (let i = 0; i < targets.length && i < 4; i++) {
    const t = targets[i];
    const ord = i + 1;
    try {
      await verifyOrigin();
      await call(['hover', 'body', ...tabArgs]).catch(() => {});
      await boundedSleep(150);
      const restStyles = sanitizeHoverStyles(JSON.parse(await call(['js', buildReadHoverStateScript(t.index), ...tabArgs])));
      const restVp = path.join(work, 'hover-' + ord + '-rest-vp.png');
      await call(['screenshot', restVp, '--viewport', ...tabArgs]);
      const restName = 'hover-' + ord + '-rest.png';
      const restStage = fs.existsSync(restVp) ? await cropViewportHover(fs.readFileSync(restVp), path.join(stageDir, restName), t.rect) : null;
      if (restStage) stagedHovers.push({ name: restName, srcPath: restStage });

      await call(['hover', '[data-gstack-measure-hover="' + t.index + '"]', ...tabArgs]);
      await boundedSleep(350);
      await verifyOrigin();
      const hoverStyles = sanitizeHoverStyles(JSON.parse(await call(['js', buildReadHoverStateScript(t.index), ...tabArgs])));
      const hoverVp = path.join(work, 'hover-' + ord + '-hover-vp.png');
      await call(['screenshot', hoverVp, '--viewport', ...tabArgs]);
      const hoverName = 'hover-' + ord + '-hover.png';
      const hoverStage = fs.existsSync(hoverVp) ? await cropViewportHover(fs.readFileSync(hoverVp), path.join(stageDir, hoverName), t.rect) : null;
      if (hoverStage) stagedHovers.push({ name: hoverName, srcPath: hoverStage });

      hovers.push({
        index: ord, tag: t.tag, label: t.label, transition: t.transition,
        restPath: restStage ? restName : null,
        hoverPath: hoverStage ? hoverName : null,
        restStyles, hoverStyles,
        changes: diffHoverStyles(restStyles, hoverStyles),
      });
    } catch (err) {
      if ((err as Error).message.includes('Redirected across origins')) throw err;
      warnings.push('hover target #' + ord + ' ("' + sanitizePageText(t.label, 30) + '") skipped: ' + (err as Error).message);
    }
  }
  await call(['hover', 'body', ...tabArgs]).catch(() => {});
  await call(['js', buildCleanupHoverTagsScript(), ...tabArgs]).catch(() => {});
  return { hovers, stagedHovers };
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
  const timeoutMs = validateTimeoutMs(opts.timeoutMs);
  const deadline = Date.now() + timeoutMs;
  const sessionName = 'dm-' + crypto.randomUUID().slice(0, 16);
  const browseEnv: Record<string, string | undefined> = { ...(opts.env ?? process.env), BROWSE_SESSION: sessionName };
  delete browseEnv.BROWSE_TAB;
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
      const diag = redactUrlsInDiagnostic((r.stderr || r.stdout || r.error || 'exit ' + r.code).trim());
      throw new Error('browse ' + args[0] + ' failed: ' + sanitizePageText(diag, 300));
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
  let sessionOpened = false;
  let consentAction: string | undefined;
  try {
    work = fs.mkdtempSync(path.join(SAFE_TMP_DIR, 'gstack-measure-browse-'));
    const T: string[] = [];

    const checkOrigin = () => verifyOrigin(T);
    const settleMs = clampSettleMs(opts.settleMs, 500);
    const applyConsent = async (): Promise<string> => {
      if (opts.dismissConsent === false) return '';
      const consentFile = path.join(work!, 'consent.js');
      fs.writeFileSync(consentFile, buildConsentDismissScript(), 'utf8');
      const hit = sanitizePageText(await call(['eval', consentFile, ...T]).catch(() => ''), 80);
      if (hit) await boundedSleep(150);
      return hit;
    };

    await call(['viewport', DESKTOP_W + 'x' + DESKTOP_H, ...T]);
    sessionOpened = true;
    await call(['goto', url, ...T]);
    await checkOrigin();
    await call(['js', 'document.fonts ? document.fonts.ready.then(() => "ok") : "ok"', ...T]).catch(() => {});
    await boundedSleep(settleMs);
    await checkOrigin();
    const consentHit = await applyConsent();
    if (consentHit) consentAction = consentHit;
    await checkOrigin();

    const stagedDesktop = await captureBrowseSlices(call, checkOrigin, T, work, 'desktop', DESKTOP_H, MAX_DESKTOP_SLICES);
    if (stagedDesktop.length === 0) throw new Error('browse capture produced no desktop screenshot.');
    let stagedHovers: StagedFile[] = [];
    if (opts.hover !== false) {
      const hRes = await captureBrowseHovers(call, checkOrigin, boundedSleep, T, work, warnings);
      hovers = hRes.hovers;
      stagedHovers = hRes.stagedHovers;
    }

    await checkOrigin();
    const digestScriptFile = path.join(work, 'digest.js');
    const digestOutFile = path.join(work, 'digest-raw.json');
    fs.writeFileSync(digestScriptFile, buildDigestBrowserScript(), 'utf8');
    await call(['eval', digestScriptFile, '--out', digestOutFile, '--raw', ...T]);
    await checkOrigin();
    if (!fs.existsSync(digestOutFile)) throw new Error('browse digest evaluation produced no output');
    const digest = sanitizeSiteDigest(JSON.parse(fs.readFileSync(digestOutFile, 'utf8')) as unknown);
    if (!isAuthorizedOrigin(url, digest.url)) {
      throw new Error('Redirected across origins: ' + redactUrlForArtifact(url) + ' -> ' + redactUrlForArtifact(digest.url));
    }

    let stagedPhone: StagedFile[] = [];
    if (opts.mobile !== false) {
      await call(['viewport', MOBILE_W + 'x' + MOBILE_H, ...T]);
      await call(['goto', url, ...T]);
      await checkOrigin();
      await boundedSleep(Math.min(settleMs, 1500));
      await checkOrigin();
      await applyConsent();
      await checkOrigin();
      stagedPhone = await captureBrowseSlices(call, checkOrigin, T, work, 'phone', MOBILE_H, MAX_MOBILE_SLICES);
      if (stagedPhone.length === 0) throw new Error('browse capture produced no phone screenshot.');
    }

    ensureSafeOutputDir(outDir, true);
    const hadPriorManifest = hasExistingMeasureManifest(outDir);
    const writtenNames = new Set<string>();
    for (const sf of stagedDesktop) {
      const dst = path.join(outDir, sf.name);
      writePrivateFile(dst, fs.readFileSync(sf.srcPath));
      writtenNames.add(sf.name);
      desktopSlices.push(dst);
    }
    for (const sf of stagedPhone) {
      const dst = path.join(outDir, sf.name);
      writePrivateFile(dst, fs.readFileSync(sf.srcPath));
      writtenNames.add(sf.name);
      phoneSlices.push(dst);
    }
    for (const sf of stagedHovers) {
      writePrivateFile(path.join(outDir, sf.name), fs.readFileSync(sf.srcPath));
      writtenNames.add(sf.name);
    }
    hovers = hovers.map((h) => ({
      ...h,
      restPath: h.restPath ? path.join(outDir, h.restPath) : null,
      hoverPath: h.hoverPath ? path.join(outDir, h.hoverPath) : null,
    }));
    const { digestJsonPath, digestMdPath, markdown } = finalizeDigestOutputs(outDir, digest, hovers);
    if (hadPriorManifest) pruneStaleSiteArtifacts(outDir, writtenNames);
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
    if (sessionOpened) {
      await execBrowse(bin, ['closetab'], CLEANUP_TIMEOUT_MS, browseEnv).catch(() => {});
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
  const timeoutMs = validateTimeoutMs(opts.timeoutMs);
  const deadline = Date.now() + timeoutMs;
  const pref = opts.engine ?? 'auto';
  const choice = selectMeasureEngine(deps, opts.env ?? process.env, { engine: pref, browseBin: opts.browseBin });
  if (!choice.engine) {
    return {
      ok: false, outDir, desktopSlices: [], phoneSlices: [], hovers: [], warnings: [],
      error: choice.error,
    };
  }
  if (choice.engine === 'aside') {
    const res = await measureSiteWithAside(url, outDir, { ...opts, timeoutMs }, deps);
    const errText = res.error ?? '';
    const isOriginRedirect = errText.includes('Redirected across origins');
    const isAsideUnavailable = (/^aside repl failed: (?!timed out)/.test(errText) && !isAsideTimeout(errText))
      || matchesAsideApiUnavailable(errText);
    if (!res.ok && !isOriginRedirect && isAsideUnavailable) {
      if (pref === 'auto') {
        const fallbackBin = opts.browseBin
          ? resolveExplicitBrowseBin(opts.browseBin, Boolean(deps.runBrowse))
          : (deps.resolveBrowseBin ?? (() => resolveBrowseBin(opts.env ?? process.env)))();
        const remaining = deadline - Date.now();
        if (fallbackBin && remaining > 0) {
          const fb = await measureSiteWithBrowse(url, outDir, fallbackBin, { ...opts, timeoutMs: remaining }, deps);
          fb.warnings.unshift('Aside unavailable (' + errText + '); fell back to gstack browse');
          return fb;
        }
        if (!fallbackBin) {
          return {
            ...res,
            ok: false,
            engine: undefined,
            error: NO_BROWSER + ': ' + NO_BROWSER_HELP + ' (ASIDE_NOT_RUNNING: ' + errText + ')',
          };
        }
      } else if (pref === 'aside' && matchesAsideApiUnavailable(errText)) {
        return {
          ...res,
          error: errText + ' — retry with --engine browse --browse-bin "$B" (or --engine auto) to use gstack\'s headless browser.',
        };
      }
    }
    return res;
  }
  return measureSiteWithBrowse(url, outDir, choice.bin, { ...opts, timeoutMs }, deps);
}
