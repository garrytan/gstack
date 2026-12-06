/**
 * Host-side orchestration, exit-code contract, and CLI helpers for opt-in
 * diagram SVG geometry + staged overflow-release clipping verification
 * (`bin/gstack-render.ts --verify`).
 *
 * Exit codes:
 *   0  pass               — 0 defects across all verified SVG targets
 *   1  fail               — 1 or more geometry / clipping defects detected
 *   2  error              — malformed SVG, missing verifier, or runtime error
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
  reason?: 'too_large' | 'invalid_svg' | 'canvas_unavailable' | 'missing_verifier' | 'parse_error';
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
  };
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
const INLINE_SVG_LIMIT_BYTES = 16_000;
export const VERIFY_EVAL_MAX_INLINE = 256_000;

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

/**
 * Wrap a user `--eval` expression for a `.svg` output step so its resolved
 * string is captured into `window.__gstackVerifyQueue` without altering its
 * return value.
 */
export function buildCaptureEvalExpression(expression: string, targetLabel: string): string {
  return [
    `Promise.resolve((0, eval)(${JSON.stringify(expression)})).then((v) => {`,
    `  if (typeof v === "string") {`,
    `    (window.__gstackVerifyQueue = window.__gstackVerifyQueue || []).push({ target: ${JSON.stringify(targetLabel)}, svg: v });`,
    `  }`,
    `  return v;`,
    `})`,
  ].join(' ');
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
 * Build the in-page expression that verifies every SVG captured during a
 * `gstack-render --verify` run (falling back to `window.__svg` if no `.svg`
 * `--out` step was queued) in the same browser session.
 */
export function buildBatchVerifyEvalExpression(options: VerifyDiagramOptions = {}): string {
  const optsJson = JSON.stringify(cleanOptions(options));
  return [
    `(async () => {`,
    `  if (typeof window.__verifyDiagram !== "function") {`,
    `    return JSON.stringify({ error: "missing_verifier" });`,
    `  }`,
    `  const queue = Array.isArray(window.__gstackVerifyQueue) && window.__gstackVerifyQueue.length > 0`,
    `    ? window.__gstackVerifyQueue`,
    `    : (typeof window.__svg === "string" ? [{ target: "window.__svg", svg: window.__svg }] : []);`,
    `  const targets = [];`,
    `  for (const item of queue) {`,
    `    const report = await window.__verifyDiagram(item.svg, ${optsJson});`,
    `    targets.push({ target: item.target, report });`,
    `  }`,
    `  return JSON.stringify({ targets });`,
    `})()`,
  ].join(' ');
}

/**
 * Build an in-page expression to verify an inline SVG string (base64-encoded
 * UTF-8 to avoid quote/newline/template-literal hazards).
 */
export function buildStandaloneVerifyEvalExpression(
  svgText: string,
  targetLabel: string,
  options: VerifyDiagramOptions = {},
): string {
  const b64 = Buffer.from(svgText, 'utf8').toString('base64');
  const optsJson = JSON.stringify(cleanOptions(options));
  return [
    `(async () => {`,
    `  if (typeof window.__verifyDiagram !== "function") {`,
    `    return JSON.stringify({ error: "missing_verifier" });`,
    `  }`,
    `  const bin = atob(${JSON.stringify(b64)});`,
    `  const bytes = new Uint8Array(bin.length);`,
    `  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);`,
    `  const svg = new TextDecoder("utf-8").decode(bytes);`,
    `  const report = await window.__verifyDiagram(svg, ${optsJson});`,
    `  return JSON.stringify({ targets: [{ target: ${JSON.stringify(targetLabel)}, report }] });`,
    `})()`,
  ].join(' ');
}

/**
 * Build an in-page expression that fetches a sibling SVG file from the active
 * loopback origin (ignoring <base href>) so large SVGs never hit argv limits.
 */
export function buildFetchVerifyEvalExpression(
  relativeFileName: string,
  targetLabel: string,
  options: VerifyDiagramOptions = {},
): string {
  const optsJson = JSON.stringify(cleanOptions(options));
  return [
    `(async () => {`,
    `  if (typeof window.__verifyDiagram !== "function") {`,
    `    return JSON.stringify({ error: "missing_verifier" });`,
    `  }`,
    `  const url = new URL(${JSON.stringify(relativeFileName)}, window.location.href).href;`,
    `  const res = await fetch(url);`,
    `  if (!res.ok) return JSON.stringify({ error: "fetch_failed_" + res.status });`,
    `  const svg = await res.text();`,
    `  const report = await window.__verifyDiagram(svg, ${optsJson});`,
    `  return JSON.stringify({ targets: [{ target: ${JSON.stringify(targetLabel)}, report }] });`,
    `})()`,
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

function makeErrorSummary(engine: RenderEngine | null, reason: string): VerifySummary {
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
 * Parse the JSON payload returned by `window.__verifyDiagram` batch/standalone
 * eval into a normalized `VerifySummary` with exit code and calibration note.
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

  const targets = parsed.targets;
  let defectCount = 0;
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
    defectCount += Array.isArray(r.defects) ? r.defects.length : 0;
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
    skippedCount,
    errorCount,
    targets,
    p50DurationMs: computeMedian(durations),
  };
}

function sanitizeInline(s: string): string {
  return s.replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 240);
}

/** Format compact, stable human-readable output lines for CLI reporting. */
export function formatVerifyHumanLines(summary: VerifySummary): string[] {
  const lines: string[] = [];
  const enginePart = summary.engine ? ` engine=${summary.engine}` : '';
  const calPart = summary.engine ? ` calibrated=${summary.calibrated}` : '';
  const reasonPart = summary.reason ? ` reason=${sanitizeInline(summary.reason)}` : '';
  lines.push(
    `VERIFY status=${summary.status}${reasonPart} targets=${summary.targets.length} defects=${summary.defectCount} skipped=${summary.skippedCount}${enginePart}${calPart} p50=${summary.p50DurationMs}ms`,
  );
  if (summary.calibrationNote) {
    lines.push(`VERIFY_NOTE ${sanitizeInline(summary.calibrationNote)}`);
  }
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
  }
  return lines;
}

function linkOrCopy(src: string, dst: string): void {
  try {
    fs.linkSync(src, dst);
  } catch {
    fs.copyFileSync(src, dst);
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
  if (!fs.existsSync(absSvg)) {
    return { summary: makeErrorSummary(null, 'svg_not_found'), engine: null, renderError: `SVG file not found: ${absSvg}` };
  }
  const bundle = options.bundlePath ?? resolveDiagramBundlePath();
  if (!bundle) {
    return {
      summary: makeErrorSummary(null, 'bundle_missing'),
      engine: null,
      renderError: 'diagram-render bundle missing; run: bun run build:diagram-render',
    };
  }
  const svgText = fs.readFileSync(absSvg, 'utf8');
  const useFetch = Buffer.byteLength(svgText, 'utf8') > INLINE_SVG_LIMIT_BYTES;
  let stageDir: string | null = null;

  try {
    let htmlFile = bundle;
    let serveRoot = path.dirname(bundle);
    let expr: string;

    if (useFetch) {
      stageDir = fs.mkdtempSync(path.join(renderTmpDir(), 'verify-'));
      htmlFile = path.join(stageDir, 'diagram-render.html');
      const targetSvg = path.join(stageDir, 'target.svg');
      linkOrCopy(bundle, htmlFile);
      fs.writeFileSync(targetSvg, svgText, 'utf8');
      serveRoot = stageDir;
      expr = buildFetchVerifyEvalExpression('target.svg', absSvg, options);
    } else {
      expr = buildStandaloneVerifyEvalExpression(svgText, absSvg, options);
    }

    const spec: RenderSpec = {
      file: htmlFile,
      serveRoot,
      waitFor: { selector: '#done', timeoutMs: Math.min(options.timeoutMs ?? 60_000, 30_000) },
      timeoutMs: options.timeoutMs ?? 60_000,
      steps: [{ kind: 'eval', expression: expr, maxInline: VERIFY_EVAL_MAX_INLINE }],
    };

    const res = await render(spec);
    const resEngine = res.engine ?? null;
    if (!res.ok) {
      return {
        summary: makeErrorSummary(resEngine, 'render_failed'),
        engine: resEngine,
        renderError: res.error,
      };
    }
    const summary = parseVerifyPayload(res.evals[0], resEngine);
    return { summary, engine: resEngine };
  } finally {
    if (stageDir) fs.rmSync(stageDir, { recursive: true, force: true });
  }
}
