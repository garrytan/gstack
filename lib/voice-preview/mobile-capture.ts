import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildScrubbedEnv,
  findPlaywrightChromiumCacheDir,
  resolveBrowseBinary,
  resolveSystemChromiumPath,
  type MobileViewportSpec,
} from './isolated-runner';
import { isInsideRoot } from './sandbox-os';
import { redactPreviewText } from './preview-gate';

export interface FixtureFilterControl {
  kind: 'click' | 'select';
  selectorTemplate: string;
  defaultValue: string;
}

export interface FixtureAppManifest {
  schema_version: 1;
  entryFile: string;
  revisionFlag: string;
  omitColumnsFlag: string;
  defaultFilterFlag?: string;
  filterControl: FixtureFilterControl;
  exportTriggerSelector: string;
  inspectSheetSelector?: string;
  saveCsvSelector?: string;
  inspectRawCsvSelector?: string;
  inspectShaSelector?: string;
  inspectRowCardSelector?: string;
}

export interface AuthenticatedMobileCaptureResult {
  ok: boolean;
  viewport: MobileViewportSpec;
  finalUrl: string;
  viewportApplied: boolean;
  scrollWidth: number;
  innerWidth: number;
  hasHorizontalOverflow: boolean;
  minTapTargetWidth: number;
  minTapTargetHeight: number;
  tapTargetsMeetMinimum: boolean;
  downloadedPath: string;
  downloadedSha256: string;
  downloadedBytes: Buffer;
  inspectSha256?: string;
  inspectMatchesDownload?: boolean;
  parsedRowCardsCount: number;
  error?: string;
}

const FILTER_VAL_RE = /^[a-z0-9_-]+$/i;
const SAFE_FLAG_RE = /^--[a-z0-9][a-z0-9-]*$/i;
const FORBIDDEN_FLAGS = new Set(['--unix', '--port', '--env-file', '--config', '--preload', '--cwd', '--inspect', '--inspect-brk']);
const SAFE_SELECTOR_RE = /^[a-zA-Z0-9_#.,:\[\]="' *>+~()-]+$/;
const FORBIDDEN_SELECTOR_RE = />>|[\r\n]|(?:^|[\s,])(?:internal|text|xpath|css|role|data-testid)=|:text-matches\b|:has-text\b/i;
const HEX64_RE = /^[0-9a-f]{64}$/i;

export function assertSafeSelector(label: string, sel: unknown): string {
  if (typeof sel !== 'string' || sel.length === 0 || sel.length > 160) {
    throw new Error(`Unsafe manifest selector for ${label}: must be a non-empty string (<=160 chars)`);
  }
  if (FORBIDDEN_SELECTOR_RE.test(sel) || !SAFE_SELECTOR_RE.test(sel)) {
    throw new Error(`Unsafe manifest selector for ${label}`);
  }
  return sel;
}

function assertSafeFlag(label: string, flag: unknown): string {
  if (typeof flag !== 'string' || !SAFE_FLAG_RE.test(flag) || FORBIDDEN_FLAGS.has(flag.toLowerCase())) {
    throw new Error(`Unsafe manifest flag for ${label}`);
  }
  return flag;
}

function assertSafeEntryFile(fixtureRoot: string, entryFile: unknown): string {
  if (typeof entryFile !== 'string' || entryFile.length === 0 || entryFile.length > 160) {
    throw new Error('Unsafe manifest entryFile: must be a non-empty relative path');
  }
  if (entryFile.startsWith('-') || path.isAbsolute(entryFile) || entryFile.includes('\0')) {
    throw new Error('Unsafe manifest entryFile: flags and absolute paths are forbidden');
  }
  const normalized = path.normalize(entryFile);
  if (normalized === '.' || normalized.startsWith('-') || path.isAbsolute(normalized)) {
    throw new Error('Unsafe manifest entryFile: normalized path cannot be a flag, dot, or absolute path');
  }
  const parts = normalized.split(/[\\/]+/);
  if (parts.some((p) => p === '..' || p.toLowerCase() === '.git')) {
    throw new Error('Unsafe manifest entryFile: traversal or .git path forbidden');
  }
  const full = path.resolve(fixtureRoot, normalized);
  if (!isInsideRoot(full, fixtureRoot)) {
    throw new Error('Unsafe manifest entryFile: escapes fixture root');
  }
  const st = fs.lstatSync(full);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('Unsafe manifest entryFile: must be a regular non-symlink file');
  }
  return normalized;
}

function optionalSafeSelector(label: string, raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  return assertSafeSelector(label, raw);
}

export function loadFixtureManifest(fixtureDir: string): FixtureAppManifest {
  const rootReal = fs.realpathSync(fixtureDir);
  const manifestPath = path.join(rootReal, 'voice-preview.manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing required voice-preview.manifest.json in ${fixtureDir}`);
  }
  const st = fs.lstatSync(manifestPath);
  if (st.isSymbolicLink() || !st.isFile() || !isInsideRoot(manifestPath, rootReal)) {
    throw new Error('voice-preview.manifest.json must be a regular non-symlink file inside the fixture root');
  }
  const parsed: unknown = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid voice-preview.manifest.json: expected JSON object');
  }
  const raw = parsed as Record<string, unknown>;
  if (raw.schema_version !== 1) {
    throw new Error('Unsupported fixture manifest schema_version (expected 1)');
  }
  const fc = raw.filterControl;
  if (!fc || typeof fc !== 'object' || Array.isArray(fc)) {
    throw new Error('Invalid manifest filterControl: expected object');
  }
  const fcObj = fc as Record<string, unknown>;
  if (fcObj.kind !== 'click' && fcObj.kind !== 'select') {
    throw new Error('Invalid manifest filterControl.kind: must be click or select');
  }
  if (typeof fcObj.defaultValue !== 'string' || !FILTER_VAL_RE.test(fcObj.defaultValue)) {
    throw new Error('Invalid manifest filterControl.defaultValue');
  }
  if (typeof fcObj.selectorTemplate !== 'string' || fcObj.selectorTemplate.length === 0) {
    throw new Error('Invalid manifest filterControl.selectorTemplate');
  }
  assertSafeSelector('filterControl.selectorTemplate', fcObj.selectorTemplate.replaceAll('{value}', fcObj.defaultValue));

  return {
    schema_version: 1,
    entryFile: assertSafeEntryFile(rootReal, raw.entryFile),
    revisionFlag: assertSafeFlag('revisionFlag', raw.revisionFlag ?? '--revision'),
    omitColumnsFlag: assertSafeFlag('omitColumnsFlag', raw.omitColumnsFlag ?? '--omit-columns'),
    defaultFilterFlag: raw.defaultFilterFlag !== undefined ? assertSafeFlag('defaultFilterFlag', raw.defaultFilterFlag) : undefined,
    filterControl: {
      kind: fcObj.kind,
      selectorTemplate: fcObj.selectorTemplate,
      defaultValue: fcObj.defaultValue,
    },
    exportTriggerSelector: assertSafeSelector('exportTriggerSelector', raw.exportTriggerSelector),
    inspectSheetSelector: optionalSafeSelector('inspectSheetSelector', raw.inspectSheetSelector),
    saveCsvSelector: optionalSafeSelector('saveCsvSelector', raw.saveCsvSelector),
    inspectRawCsvSelector: optionalSafeSelector('inspectRawCsvSelector', raw.inspectRawCsvSelector),
    inspectShaSelector: optionalSafeSelector('inspectShaSelector', raw.inspectShaSelector),
    inspectRowCardSelector: optionalSafeSelector('inspectRowCardSelector', raw.inspectRowCardSelector),
  };
}

function assertLoopbackHttpUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Capture URL must use http or https');
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost' && parsed.hostname !== '[::1]') {
    throw new Error(`Capture URL must target loopback host, got ${parsed.hostname}`);
  }
  return parsed.toString();
}

function runAsyncChild(
  cmd: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      resolve({ status: null, stdout, stderr: `${stderr}\ntimed out after ${timeoutMs}ms` });
    }, timeoutMs);
    child.stdout?.on('data', (c) => { stdout += String(c); });
    child.stderr?.on('data', (c) => { stderr += String(c); });
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status: null, stdout, stderr: `${stderr}\n${err.message}` });
    });
    child.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
  });
}

function buildSafeBrowseEnv(outDir: string, stateFile: string, shortTmpDir: string): NodeJS.ProcessEnv {
  const extra: Record<string, string> = {
    BROWSE_STATE_FILE: stateFile,
    GSTACK_STATE_ROOT: path.join(outDir, 'gstack-state'),
    GSTACK_HOME: path.join(outDir, 'gstack-state'),
    GSTACK_TELEMETRY_OFF: '1',
    XDG_CONFIG_HOME: path.join(outDir, 'xdg-config'),
    XDG_CACHE_HOME: path.join(outDir, 'xdg-cache'),
  };
  const pwCacheDir = findPlaywrightChromiumCacheDir();
  if (pwCacheDir) extra.PLAYWRIGHT_BROWSERS_PATH = pwCacheDir;
  if (process.env.CI) extra.CI = process.env.CI;
  if (process.env.CONTAINER) extra.CONTAINER = process.env.CONTAINER;
  if (process.env.GSTACK_CHROMIUM_NO_SANDBOX) extra.GSTACK_CHROMIUM_NO_SANDBOX = process.env.GSTACK_CHROMIUM_NO_SANDBOX;
  if (process.env.GSTACK_CHROMIUM_PATH) {
    extra.GSTACK_CHROMIUM_PATH = process.env.GSTACK_CHROMIUM_PATH;
  } else if (!pwCacheDir) {
    const sysChrome = resolveSystemChromiumPath();
    if (sysChrome) extra.GSTACK_CHROMIUM_PATH = sysChrome;
  }
  return buildScrubbedEnv(outDir, shortTmpDir, extra);
}

function buildCaptureScript(manifest: FixtureAppManifest, filterValue: string, skipFilterAction = false): string {
  const resolvedFilterSel = assertSafeSelector(
    'filterControl.selectorTemplate',
    manifest.filterControl.selectorTemplate.replaceAll('{value}', filterValue),
  );
  assertSafeSelector('exportTriggerSelector', manifest.exportTriggerSelector);
  if (manifest.inspectSheetSelector) assertSafeSelector('inspectSheetSelector', manifest.inspectSheetSelector);
  if (manifest.saveCsvSelector) assertSafeSelector('saveCsvSelector', manifest.saveCsvSelector);
  if (manifest.inspectRawCsvSelector) assertSafeSelector('inspectRawCsvSelector', manifest.inspectRawCsvSelector);
  if (manifest.inspectShaSelector) assertSafeSelector('inspectShaSelector', manifest.inspectShaSelector);
  if (manifest.inspectRowCardSelector) assertSafeSelector('inspectRowCardSelector', manifest.inspectRowCardSelector);

  const measureFn = [
    'const measureLayout = () => page.evaluate(() => {',
    '  const controls = Array.from(document.querySelectorAll("button, select, a[href], input:not([type=hidden])"));',
    '  const rects = controls.map((el) => { const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; }).filter((r) => r.w > 0 && r.h > 0);',
    '  let maxRight = document.documentElement.scrollWidth;',
    '  for (const el of Array.from(document.querySelectorAll("body *"))) {',
    '    const r = el.getBoundingClientRect();',
    '    if (r.width > 0 && r.height > 0 && Math.ceil(r.right) > maxRight) maxRight = Math.ceil(r.right);',
    '  }',
    '  return { finalUrl: window.location.href, scrollWidth: maxRight, innerWidth: window.innerWidth, minW: rects.length ? Math.min(...rects.map((r) => r.w)) : 0, minH: rects.length ? Math.min(...rects.map((r) => r.h)) : 0 };',
    '});',
  ].join('\n');

  const filterActionCode = skipFilterAction
    ? ''
    : manifest.filterControl.kind === 'select'
      ? `await page.selectOption(${JSON.stringify(resolvedFilterSel)}, ${JSON.stringify(filterValue)});`
      : `await page.click(${JSON.stringify(resolvedFilterSel)});`;

  const downloadStepCode = manifest.saveCsvSelector
    ? [
        `await page.click(${JSON.stringify(manifest.exportTriggerSelector)});`,
        manifest.inspectSheetSelector
          ? `await page.waitForSelector(${JSON.stringify(manifest.inspectSheetSelector)}, { timeout: 10000 });`
          : '',
        'const postMetrics = await measureLayout();',
        'const inspect = await page.evaluate(() => ({',
        `  rawCsv: ${manifest.inspectRawCsvSelector ? `document.querySelector(${JSON.stringify(manifest.inspectRawCsvSelector)})?.textContent || ''` : "''"},`,
        `  sha: ${manifest.inspectShaSelector ? `(document.querySelector(${JSON.stringify(manifest.inspectShaSelector)})?.textContent || '').trim()` : "''"},`,
        `  parsedCount: ${manifest.inspectRowCardSelector ? `document.querySelectorAll(${JSON.stringify(manifest.inspectRowCardSelector)}).length` : '0'},`,
        '}));',
        `await Promise.all([page.waitForEvent('download', { timeout: 10000 }), page.click(${JSON.stringify(manifest.saveCsvSelector)})]);`,
      ].join('\n')
    : [
        'const postMetrics = await measureLayout();',
        'const inspect = { rawCsv: "", sha: "", parsedCount: 0 };',
        `await Promise.all([page.waitForEvent('download', { timeout: 10000 }), page.click(${JSON.stringify(manifest.exportTriggerSelector)})]);`,
      ].join('\n');

  return [
    measureFn,
    'const initialMetrics = await measureLayout();',
    filterActionCode,
    downloadStepCode,
    'const metrics = {',
    '  finalUrl: postMetrics.finalUrl || initialMetrics.finalUrl,',
    '  scrollWidth: Math.max(initialMetrics.scrollWidth, postMetrics.scrollWidth),',
    '  innerWidth: Math.max(initialMetrics.innerWidth, postMetrics.innerWidth),',
    '  minW: Math.min(initialMetrics.minW, postMetrics.minW),',
    '  minH: Math.min(initialMetrics.minH, postMetrics.minH),',
    '};',
    'return { metrics, inspect };',
  ].join('\n');
}

function failedCapture(viewport: MobileViewportSpec, error: string): AuthenticatedMobileCaptureResult {
  return {
    ok: false,
    viewport,
    finalUrl: '',
    viewportApplied: false,
    scrollWidth: 0,
    innerWidth: 0,
    hasHorizontalOverflow: true,
    minTapTargetWidth: 0,
    minTapTargetHeight: 0,
    tapTargetsMeetMinimum: false,
    downloadedPath: '',
    downloadedSha256: '',
    downloadedBytes: Buffer.alloc(0),
    parsedRowCardsCount: 0,
    error,
  };
}

export async function captureAuthenticatedMobileCsv(opts: {
  url: string;
  viewport: MobileViewportSpec;
  manifest: FixtureAppManifest;
  filterValue?: string;
  skipFilterAction?: boolean;
  outDir: string;
  browseBinOverride?: string;
  timeoutMs?: number;
}): Promise<AuthenticatedMobileCaptureResult> {
  const browseBin = resolveBrowseBinary(opts.browseBinOverride);
  if (!browseBin) return failedCapture(opts.viewport, 'browse binary not found');
  const filterValue = opts.filterValue ?? opts.manifest.filterControl.defaultValue;
  if (!FILTER_VAL_RE.test(filterValue)) {
    return failedCapture(opts.viewport, `Invalid filter value: ${filterValue}`);
  }

  let safeUrl: string;
  const secretTokens: string[] = [];
  try {
    safeUrl = assertLoopbackHttpUrl(opts.url);
    const parsedUrl = new URL(safeUrl);
    for (const k of ['token', 'code']) {
      const v = parsedUrl.searchParams.get(k);
      if (v) secretTokens.push(v);
    }
  } catch (err) {
    return failedCapture(opts.viewport, err instanceof Error ? err.message : String(err));
  }

  fs.mkdirSync(opts.outDir, { recursive: true, mode: 0o700 });
  const downloadsDir = path.join(opts.outDir, 'downloads');
  fs.rmSync(downloadsDir, { recursive: true, force: true });
  fs.mkdirSync(downloadsDir, { recursive: true, mode: 0o700 });
  const stateFile = path.join(opts.outDir, 'browse-state.json');
  const scriptFile = path.join(opts.outDir, 'capture-auth-mobile.mjs');
  const shortTmpBase = process.platform !== 'win32' && os.tmpdir().length > 40 ? '/tmp' : os.tmpdir();
  const shortTmpDir = fs.mkdtempSync(path.join(shortTmpBase, 'vp-m-'));
  let runB: ((args: string[]) => Promise<{ status: number | null; stdout: string; stderr: string }>) | null = null;

  try {
    const env = buildSafeBrowseEnv(opts.outDir, stateFile, shortTmpDir);
    const stagedOutDir = path.join(shortTmpDir, 'dl');
    fs.mkdirSync(stagedOutDir, { recursive: true, mode: 0o700 });
    const timeout = opts.timeoutMs ?? 45_000;
    runB = (args: string[]) => runAsyncChild(browseBin, args, opts.outDir, env, timeout);

    const vpArgs = opts.viewport.deviceName
      ? ['device', opts.viewport.deviceName]
      : ['viewport', `${opts.viewport.width}x${opts.viewport.height}`];
    const vpRes = await runB(vpArgs);
    if (vpRes.status !== 0) throw new Error(`browse viewport/device failed: ${redactPreviewText(vpRes.stderr || vpRes.stdout, secretTokens)}`);

    const gotoRes = await runB(['goto', safeUrl]);
    if (gotoRes.status !== 0) throw new Error(`browse goto failed: ${redactPreviewText(gotoRes.stderr || gotoRes.stdout, secretTokens)}`);

    fs.writeFileSync(scriptFile, buildCaptureScript(opts.manifest, filterValue, opts.skipFilterAction === true), { encoding: 'utf8', mode: 0o600 });
    const rcRes = await runB(['run-code', '--timeout', String(Math.min(timeout, 30_000)), '--out', stagedOutDir, '--json', '--file', scriptFile]);
    if (rcRes.status !== 0) throw new Error(`browse run-code failed (status=${rcRes.status}): ${redactPreviewText(rcRes.stderr || rcRes.stdout, secretTokens)}`);

    const payload = JSON.parse(rcRes.stdout.trim()) as {
      result?: {
        metrics: { finalUrl: string; scrollWidth: number; innerWidth: number; minW: number; minH: number };
        inspect: { rawCsv: string; sha: string; parsedCount: number };
      };
      artifacts?: Array<{ name: string; path: string; bytes: number }>;
    };
    const csvArtifact = (payload.artifacts ?? []).find((a) => a.name.endsWith('.csv') || a.path.endsWith('.csv'));
    if (!csvArtifact?.path || !fs.existsSync(csvArtifact.path)) {
      throw new Error('No fresh .csv download artifact captured by browse run-code');
    }
    const artifactSt = fs.lstatSync(csvArtifact.path);
    if (artifactSt.isSymbolicLink() || !artifactSt.isFile() || !isInsideRoot(csvArtifact.path, stagedOutDir)) {
      throw new Error('Downloaded .csv artifact failed regular-file/staging containment check');
    }
    const safeFileName = path.basename(csvArtifact.path);
    const downloadedPath = path.join(downloadsDir, safeFileName);
    fs.copyFileSync(csvArtifact.path, downloadedPath, fs.constants.COPYFILE_EXCL);
    const downloadedBytes = fs.readFileSync(downloadedPath);
    if (downloadedBytes.length === 0) throw new Error('Downloaded .csv artifact is empty');

    const downloadedSha256 = createHash('sha256').update(downloadedBytes).digest('hex');
    const metrics = payload.result?.metrics ?? { finalUrl: '', scrollWidth: 9999, innerWidth: 0, minW: 0, minH: 0 };
    const inspect = payload.result?.inspect;
    const expectsRawInspect = Boolean(opts.manifest.inspectRawCsvSelector);
    const expectsShaInspect = Boolean(opts.manifest.inspectShaSelector);
    const expectsRowCards = Boolean(opts.manifest.inspectRowCardSelector);

    let inspectSha256: string | undefined;
    let inspectMatchesDownload: boolean | undefined;
    if (expectsRawInspect || expectsShaInspect) {
      const rawOk = !expectsRawInspect || Boolean(inspect?.rawCsv && inspect.rawCsv.length > 0);
      inspectSha256 = inspect?.rawCsv ? createHash('sha256').update(Buffer.from(inspect.rawCsv, 'utf8')).digest('hex') : '';
      const shaText = (inspect?.sha ?? '').trim();
      const shaOk = !expectsShaInspect || (HEX64_RE.test(shaText) && shaText.toLowerCase() === downloadedSha256);
      const bytesOk = !expectsRawInspect || inspectSha256 === downloadedSha256;
      inspectMatchesDownload = rawOk && shaOk && bytesOk;
    }
    const rowCardsOk = !expectsRowCards || (inspect?.parsedCount ?? 0) > 0;
    const viewportApplied = metrics.innerWidth > 0 && metrics.innerWidth <= opts.viewport.width;
    const hasHorizontalOverflow = !viewportApplied || metrics.scrollWidth > metrics.innerWidth;
    const tapTargetsMeetMinimum = metrics.minW >= 44 && metrics.minH >= 44;
    const ok = viewportApplied && !hasHorizontalOverflow && tapTargetsMeetMinimum && rowCardsOk && inspectMatchesDownload !== false;

    return {
      ok,
      viewport: opts.viewport,
      finalUrl: redactPreviewText(metrics.finalUrl, secretTokens),
      viewportApplied,
      scrollWidth: metrics.scrollWidth,
      innerWidth: metrics.innerWidth,
      hasHorizontalOverflow,
      minTapTargetWidth: metrics.minW,
      minTapTargetHeight: metrics.minH,
      tapTargetsMeetMinimum,
      downloadedPath,
      downloadedSha256,
      downloadedBytes,
      inspectSha256,
      inspectMatchesDownload,
      parsedRowCardsCount: inspect?.parsedCount ?? 0,
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return failedCapture(opts.viewport, redactPreviewText(rawMsg, secretTokens));
  } finally {
    if (runB) {
      try { await runB(['stop']); } catch { /* ignore */ }
    }
    try { fs.rmSync(shortTmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
