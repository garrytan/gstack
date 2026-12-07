/**
 * Host-side orchestration, exit-code contract, and CLI helpers for opt-in
 * diagram SVG geometry + staged overflow-release clipping verification
 * (`bin/gstack-render.ts --verify`).
 *
 * Exit codes:
 *   0  pass               — 0 defects across all verified SVG targets
 *   1  fail               — 1 or more geometry / clipping defects detected
 *   2  error              — malformed SVG, missing verifier, usage/runtime error, or unavailable clip check
 *   3  skipped: too_large — SVG raster area exceeded maxPixels (>16 MP default)
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  render,
  renderTmpDir,
  type RenderEngine,
  type RenderSpec,
} from './aside-render';

export type VerifyStatus = 'pass' | 'fail' | 'skipped' | 'error';

export type VerifyDefectCode =
  | 'out-of-viewbox'
  | 'clipped-overflow'
  | 'text-overflow'
  | 'sibling-collision'
  | 'cluster-label-collision'
  | 'zero-area-node';

export interface VerifyBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface VerifyDefect {
  code: VerifyDefectCode;
  severity: 'high' | 'medium';
  message: string;
  element?: string;
  text?: string;
  overflowPx?: number;
  clippedPixels?: number;
  box?: VerifyBox;
}

export interface VerifyDiagramOptions {
  targetWidthPx?: number;
  maxPixels?: number;
  releasePadPx?: number;
  tolerancePx?: number;
}

export interface VerifyDiagramReport {
  status: VerifyStatus;
  reason?:
    | 'too_large'
    | 'invalid_svg'
    | 'canvas_unavailable'
    | 'clip_check_unavailable'
    | 'missing_verifier'
    | 'parse_error'
    | 'verify_exception';
  viewBox: { x: number; y: number; width: number; height: number };
  rasterPixels: number;
  maxPixels: number;
  durationMs: number;
  defects: VerifyDefect[];
  metrics: {
    elementsChecked: number;
    nodesChecked: number;
    textsChecked: number;
    clustersChecked: number;
    clipReleasePixels: number;
    clipReleaseRan: boolean;
    totalDefects?: number;
    truncatedDefects?: number;
    countIsLowerBound?: boolean;
  };
}

export interface VerifyTargetInput {
  target: string;
  svg: string;
}

export interface VerifyTargetResult {
  target: string;
  report: VerifyDiagramReport;
}

export interface VerifySummary {
  status: VerifyStatus;
  reason?: string;
  exitCode: number;
  engine: RenderEngine | null;
  calibrated: boolean;
  calibrationNote?: string;
  defectCount: number;
  defectCountIsLowerBound?: boolean;
  skippedCount: number;
  errorCount: number;
  targets: VerifyTargetResult[];
  p50DurationMs: number;
}

export interface VerifyFileOptions extends VerifyDiagramOptions {
  timeoutMs?: number;
  bundlePath?: string;
}

export const VERIFY_EXIT_CODES = {
  PASS: 0,
  FAIL: 1,
  ERROR: 2,
  SKIPPED_TOO_LARGE: 3,
} as const;

export const DEFAULT_MAX_PIXELS = 16_000_000;
export const VERIFY_EVAL_MAX_INLINE = 256_000;
export const WINDOW_SVG_READ_EXPR = '(() => (typeof window.__svg === "string" ? window.__svg : ""))()';

const SAFE_REASON_RE = /^[a-z0-9_.-]{1,48}$/i;

/** Resolve the committed offline diagram-render bundle on disk. */
export function resolveDiagramBundlePath(repoRoot?: string): string | null {
  const candidates: string[] = [];
  if (repoRoot) {
    candidates.push(path.join(repoRoot, 'lib', 'diagram-render', 'dist', 'diagram-render.html'));
  }
  candidates.push(path.resolve(import.meta.dir, 'diagram-render', 'dist', 'diagram-render.html'));
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function cleanOptions(options: VerifyDiagramOptions): VerifyDiagramOptions {
  const out: VerifyDiagramOptions = {};
  if (options.targetWidthPx !== undefined) out.targetWidthPx = options.targetWidthPx;
  if (options.maxPixels !== undefined) out.maxPixels = options.maxPixels;
  if (options.releasePadPx !== undefined) out.releasePadPx = options.releasePadPx;
  if (options.tolerancePx !== undefined) out.tolerancePx = options.tolerancePx;
  return out;
}

/**
 * Build an in-page expression that fetches a staged JSON array of
 * `{ target, svg }` entries from the active loopback origin (ignoring <base href>)
 * and verifies every target inside the trusted diagram-render page.
 */
export function buildFetchTargetsVerifyEvalExpression(
  relativeFileName: string,
  options: VerifyDiagramOptions = {},
): string {
  const optsJson = JSON.stringify(cleanOptions(options));
  return [
    '(async () => {',
    '  if (typeof window.__verifyDiagram !== "function") {',
    '    return JSON.stringify({ error: "missing_verifier" });',
    '  }',
    `  const url = new URL(${JSON.stringify(relativeFileName)}, window.location.href).href;`,
    '  const res = await fetch(url);',
    '  if (!res.ok) return JSON.stringify({ error: "fetch_failed_" + res.status });',
    '  const items = await res.json();',
    '  if (!Array.isArray(items) || items.length === 0) return JSON.stringify({ error: "no_verify_targets" });',
    '  const targets = [];',
    '  for (const item of items) {',
    '    try {',
    `      const report = await window.__verifyDiagram(item.svg, ${optsJson});`,
    '      targets.push({ target: item.target, report });',
    '    } catch {',
    `      targets.push({ target: item.target, report: { status: "error", reason: "verify_exception", viewBox: { x: 0, y: 0, width: 0, height: 0 }, rasterPixels: 0, maxPixels: ${JSON.stringify(options.maxPixels ?? DEFAULT_MAX_PIXELS)}, durationMs: 0, defects: [], metrics: { elementsChecked: 0, nodesChecked: 0, textsChecked: 0, clustersChecked: 0, clipReleasePixels: 0, clipReleaseRan: false } } });`,
    '    }',
    '  }',
    '  return JSON.stringify({ targets });',
    '})()',
  ].join(' ');
}

export function computeMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const val = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.round(val * 10) / 10;
}

export function exitCodeForVerifySummary(summary: Pick<VerifySummary, 'status' | 'reason'>): number {
  if (summary.status === 'error') return VERIFY_EXIT_CODES.ERROR;
  if (summary.status === 'fail') return VERIFY_EXIT_CODES.FAIL;
  if (summary.status === 'skipped') return VERIFY_EXIT_CODES.SKIPPED_TOO_LARGE;
  return VERIFY_EXIT_CODES.PASS;
}

export function makeErrorSummary(engine: RenderEngine | null, reason: string): VerifySummary {
  const calibrated = engine === 'browse';
  return {
    status: 'error',
    reason,
    exitCode: VERIFY_EXIT_CODES.ERROR,
    engine,
    calibrated,
    ...(engine === 'aside' ? { calibrationNote: 'uncalibrated on aside engine until macOS verification' } : {}),
    defectCount: 0,
    skippedCount: 0,
    errorCount: 1,
    targets: [],
    p50DurationMs: 0,
  };
}

/**
 * Parse the JSON payload returned by `window.__verifyDiagram` into a
 * normalized `VerifySummary` with exit code and calibration note.
 */
export function parseVerifyPayload(raw: string | undefined, engine: RenderEngine | null): VerifySummary {
  if (!raw || !raw.trim()) return makeErrorSummary(engine, 'empty_verify_payload');
  let parsed: { error?: string; targets?: VerifyTargetResult[] };
  try {
    parsed = JSON.parse(raw);
  } catch {
    return makeErrorSummary(engine, 'invalid_verify_json');
  }
  if (parsed.error) return makeErrorSummary(engine, parsed.error);
  if (!Array.isArray(parsed.targets)) return makeErrorSummary(engine, 'missing_verify_targets');
  if (parsed.targets.length === 0) return makeErrorSummary(engine, 'no_verify_targets');

  const targets = parsed.targets;
  let defectCount = 0;
  let defectCountIsLowerBound = false;
  let skippedCount = 0;
  let errorCount = 0;
  let firstSkipReason: string | undefined;
  let firstErrorReason: string | undefined;
  const durations: number[] = [];

  for (const t of targets) {
    const r = t.report;
    if (!r || typeof r.status !== 'string') {
      errorCount++;
      firstErrorReason ??= 'invalid_target_report';
      continue;
    }
    durations.push(Number.isFinite(r.durationMs) ? r.durationMs : 0);
    const reportedDefects = Array.isArray(r.defects) ? r.defects.length : 0;
    const totalForTarget =
      typeof r.metrics?.totalDefects === 'number' && Number.isFinite(r.metrics.totalDefects)
        ? Math.max(reportedDefects, r.metrics.totalDefects)
        : reportedDefects;
    defectCount += totalForTarget;
    if (r.metrics?.countIsLowerBound) defectCountIsLowerBound = true;
    if (r.status === 'error') {
      errorCount++;
      firstErrorReason ??= r.reason ?? 'verify_error';
    } else if (r.status === 'skipped') {
      skippedCount++;
      firstSkipReason ??= r.reason ?? 'too_large';
    }
  }

  let status: VerifyStatus = 'pass';
  let reason: string | undefined;
  if (errorCount > 0) {
    status = 'error';
    reason = firstErrorReason;
  } else if (defectCount > 0 || targets.some((t) => t.report?.status === 'fail')) {
    status = 'fail';
  } else if (skippedCount > 0) {
    status = 'skipped';
    reason = firstSkipReason ?? 'too_large';
  }

  const calibrated = engine === 'browse';
  return {
    status,
    ...(reason ? { reason } : {}),
    exitCode: exitCodeForVerifySummary({ status, reason }),
    engine,
    calibrated,
    ...(engine === 'aside' ? { calibrationNote: 'uncalibrated on aside engine until macOS verification' } : {}),
    defectCount,
    ...(defectCountIsLowerBound ? { defectCountIsLowerBound: true } : {}),
    skippedCount,
    errorCount,
    targets,
    p50DurationMs: computeMedian(durations),
  };
}

function sanitizeInline(s: string): string {
  return s
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/═══/g, '===')
    .slice(0, 240);
}

function safeEnumReason(reason: string | undefined): string {
  if (!reason) return '';
  return SAFE_REASON_RE.test(reason) ? reason : 'verify_error';
}

/**
 * Trusted fixed-schema summary lines safe to print outside the untrusted
 * content fence (contains only enums, counts, engine name, and timing).
 */
export function formatVerifySummaryLines(summary: VerifySummary): string[] {
  const lines: string[] = [];
  const enginePart = summary.engine ? ` engine=${summary.engine}` : '';
  const calPart = summary.engine ? ` calibrated=${summary.calibrated}` : '';
  const safeReason = safeEnumReason(summary.reason);
  const reasonPart = safeReason ? ` reason=${safeReason}` : '';
  const defectStr = `${summary.defectCount}${summary.defectCountIsLowerBound ? '+' : ''}`;
  lines.push(
    `VERIFY status=${summary.status}${reasonPart} targets=${summary.targets.length} defects=${defectStr} skipped=${summary.skippedCount}${enginePart}${calPart} p50=${summary.p50DurationMs}ms`,
  );
  if (summary.calibrationNote) {
    lines.push(`VERIFY_NOTE ${sanitizeInline(summary.calibrationNote)}`);
  }
  return lines;
}

/**
 * Per-target detail lines carrying SVG-derived text, element labels, or file
 * paths; emit inside the UNTRUSTED WEB CONTENT fence.
 */
export function formatVerifyDetailLines(summary: VerifySummary): string[] {
  const lines: string[] = [];
  for (const t of summary.targets) {
    const r = t.report;
    const target = sanitizeInline(t.target);
    if (r.status === 'skipped') {
      lines.push(
        `  SKIP ${target}: ${sanitizeInline(r.reason ?? 'too_large')} (${r.rasterPixels} px > ${r.maxPixels} px cap)`,
      );
      continue;
    }
    if (r.status === 'error') {
      lines.push(`  ERROR ${target}: ${sanitizeInline(r.reason ?? 'verify_error')}`);
      continue;
    }
    for (const d of r.defects) {
      lines.push(`  DEFECT [${d.code}] (${d.severity}) ${target}: ${sanitizeInline(d.message)}`);
    }
    if (r.metrics?.truncatedDefects && r.metrics.truncatedDefects > 0) {
      const countLabel = r.metrics.countIsLowerBound
        ? `at least ${r.metrics.truncatedDefects}`
        : String(r.metrics.truncatedDefects);
      lines.push(`  TRUNCATED ${target}: ${countLabel} additional defects omitted`);
    }
  }
  return lines;
}

/** Format compact human-readable output lines (summary followed by details). */
export function formatVerifyHumanLines(summary: VerifySummary): string[] {
  return [...formatVerifySummaryLines(summary), ...formatVerifyDetailLines(summary)];
}

/** Format the VERIFY_JSON line with fence markers neutralized. */
export function formatVerifyJsonLine(summary: VerifySummary): string {
  return `VERIFY_JSON=${JSON.stringify(summary).replace(/═══/g, '===')}`;
}

function linkOrCopy(src: string, dst: string): void {
  try {
    fs.linkSync(src, dst);
  } catch {
    fs.copyFileSync(src, dst);
  }
}

/**
 * Verify one or more SVG targets inside the trusted offline diagram-render
 * page via `lib/aside-render.ts`. Never executes inside an untrusted user HTML
 * page.
 */
export async function verifySvgTargets(
  rawTargets: VerifyTargetInput[],
  options: VerifyFileOptions = {},
): Promise<{ summary: VerifySummary; engine: RenderEngine | null; renderError?: string }> {
  if (rawTargets.length === 0) {
    return {
      summary: makeErrorSummary(null, 'no_verify_targets'),
      engine: null,
      renderError: 'no SVG targets produced to verify',
    };
  }
  const bundle = options.bundlePath ?? resolveDiagramBundlePath();
  if (!bundle) {
    return {
      summary: makeErrorSummary(null, 'bundle_missing'),
      engine: null,
      renderError: 'diagram-render bundle missing; run: bun run build:diagram-render',
    };
  }

  let stageDir: string | null = null;
  let resEngine: RenderEngine | null = null;

  try {
    stageDir = fs.mkdtempSync(path.join(renderTmpDir(), 'verify-'));
    const reportOutPath = path.join(stageDir, 'verify-report.json');
    const htmlFile = path.join(stageDir, 'diagram-render.html');
    const targetsFile = path.join(stageDir, 'targets.json');
    linkOrCopy(bundle, htmlFile);
    fs.writeFileSync(targetsFile, JSON.stringify(rawTargets), { encoding: 'utf8', mode: 0o600 });
    const expr = buildFetchTargetsVerifyEvalExpression('targets.json', options);

    const spec: RenderSpec = {
      file: htmlFile,
      serveRoot: stageDir,
      waitFor: { selector: '#done', timeoutMs: Math.min(options.timeoutMs ?? 60_000, 30_000) },
      timeoutMs: options.timeoutMs ?? 60_000,
      steps: [{ kind: 'eval', expression: expr, out: reportOutPath }],
    };

    const res = await render(spec);
    resEngine = res.engine ?? null;
    if (!res.ok) {
      return {
        summary: makeErrorSummary(resEngine, 'render_failed'),
        engine: resEngine,
        renderError: res.error,
      };
    }
    const rawPayload = fs.existsSync(reportOutPath) ? fs.readFileSync(reportOutPath, 'utf8') : res.evals[0];
    const summary = parseVerifyPayload(rawPayload, resEngine);
    return { summary, engine: resEngine };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      summary: makeErrorSummary(resEngine, 'verify_io_error'),
      engine: resEngine,
      renderError: `diagram verification I/O error: ${msg}`,
    };
  } finally {
    if (stageDir) fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

/**
 * Verify a standalone `.svg` file on disk inside the trusted offline
 * diagram-render page via `lib/aside-render.ts`.
 */
export async function verifySvgFile(
  svgPath: string,
  options: VerifyFileOptions = {},
): Promise<{ summary: VerifySummary; engine: RenderEngine | null; renderError?: string }> {
  const absSvg = path.resolve(svgPath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absSvg);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    const reason = code === 'ENOENT' ? 'svg_not_found' : 'svg_read_failed';
    const msg = err instanceof Error ? err.message : String(err);
    return {
      summary: makeErrorSummary(null, reason),
      engine: null,
      renderError: code === 'ENOENT' ? `SVG file not found: ${absSvg}` : `failed to read SVG file ${absSvg}: ${msg}`,
    };
  }
  if (!stat.isFile()) {
    return {
      summary: makeErrorSummary(null, 'svg_read_failed'),
      engine: null,
      renderError: `SVG path is not a regular file: ${absSvg}`,
    };
  }
  let svgText: string;
  try {
    svgText = fs.readFileSync(absSvg, 'utf8');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      summary: makeErrorSummary(null, 'svg_read_failed'),
      engine: null,
      renderError: `failed to read SVG file ${absSvg}: ${msg}`,
    };
  }
  return verifySvgTargets([{ target: absSvg, svg: svgText }], options);
}
