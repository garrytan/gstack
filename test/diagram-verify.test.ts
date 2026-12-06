/**
 * Diagram SVG geometry verifier & staged overflow-release clipping oracle tests:
 *   1. Host-side unit tests (exit codes 0/1/2/3, Aside uncalibrated note, payload
 *      parsing, human formatting, expression builders, CLI argument guards).
 *   2. Real Chromium validation against committed lib/diagram-render/dist/diagram-render.html:
 *      - >=20 seeded defective SVGs -> >=90% recall;
 *      - >=20 clean FP-trap SVGs (nested Mermaid/architecture subgraphs, decorative
 *        clip-path/mask gradients, charts, repo SVGs) -> <=5% FP;
 *      - >16 MP oversized SVGs -> 100% status "skipped" / reason "too_large" / exit 3;
 *      - p50 latency overhead <=400 ms;
 *      - malformed SVG -> status "error" / exit 2.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { bunIsolationArgs } from '../lib/bun-isolation';
import {
  buildBatchVerifyEvalExpression,
  buildCaptureEvalExpression,
  buildStandaloneVerifyEvalExpression,
  computeMedian,
  DEFAULT_MAX_PIXELS,
  exitCodeForVerifySummary,
  formatVerifyHumanLines,
  parseVerifyPayload,
  resolveDiagramBundlePath,
  VERIFY_EXIT_CODES,
  type VerifyDiagramReport,
} from '../lib/diagram-verify';
import {
  CLEAN_FP_TRAP_FIXTURES,
  OVERSIZED_CAP_FIXTURES,
  SEEDED_DEFECTIVE_SVGS,
  type CleanTrapFixture,
} from './helpers/diagram-verify-fixtures';

const ROOT = path.resolve(import.meta.dir, '..');
const DIST_DIR = path.join(ROOT, 'lib', 'diagram-render', 'dist');
const RENDER_CLI = path.join(ROOT, 'bin', 'gstack-render.ts');
const POSIX = process.platform !== 'win32';
const CHROMIUM =
  process.env.GSTACK_CHROMIUM_PATH ||
  (() => {
    try {
      const p = chromium.executablePath();
      if (p && fs.existsSync(p)) return p;
    } catch {}
    return '';
  })() ||
  (POSIX && fs.existsSync('/usr/local/bin/chromium') ? '/usr/local/bin/chromium' : '');
const CHROMIUM_AVAILABLE = Boolean(CHROMIUM) && fs.existsSync(CHROMIUM);

function makeReport(overrides: Partial<VerifyDiagramReport> = {}): VerifyDiagramReport {
  return {
    status: 'pass',
    viewBox: { x: 0, y: 0, width: 400, height: 200 },
    rasterPixels: 80_000,
    maxPixels: DEFAULT_MAX_PIXELS,
    durationMs: 24.5,
    defects: [],
    metrics: {
      elementsChecked: 8,
      nodesChecked: 2,
      textsChecked: 2,
      clustersChecked: 0,
      clipReleasePixels: 0,
      clipReleaseRan: true,
    },
    ...overrides,
  };
}

describe('lib/diagram-verify host contract', () => {
  test('resolves committed diagram-render bundle', () => {
    const p = resolveDiagramBundlePath(ROOT);
    expect(p).not.toBeNull();
    expect(fs.existsSync(p!)).toBe(true);
  });

  test('maps status to standardized exit codes 0 / 1 / 2 / 3', () => {
    expect(exitCodeForVerifySummary({ status: 'pass' })).toBe(VERIFY_EXIT_CODES.PASS);
    expect(exitCodeForVerifySummary({ status: 'fail' })).toBe(VERIFY_EXIT_CODES.FAIL);
    expect(exitCodeForVerifySummary({ status: 'error', reason: 'invalid_svg' })).toBe(VERIFY_EXIT_CODES.ERROR);
    expect(exitCodeForVerifySummary({ status: 'skipped', reason: 'too_large' })).toBe(VERIFY_EXIT_CODES.SKIPPED_TOO_LARGE);
  });

  test('parseVerifyPayload handles pass, fail, skipped: too_large, error, and Aside calibration note', () => {
    const pass = parseVerifyPayload(JSON.stringify({ targets: [{ target: 'a.svg', report: makeReport() }] }), 'browse');
    expect(pass.status).toBe('pass');
    expect(pass.exitCode).toBe(0);
    expect(pass.calibrated).toBe(true);
    expect(pass.calibrationNote).toBeUndefined();

    const asidePass = parseVerifyPayload(JSON.stringify({ targets: [{ target: 'a.svg', report: makeReport() }] }), 'aside');
    expect(asidePass.calibrated).toBe(false);
    expect(asidePass.calibrationNote).toContain('uncalibrated');

    const fail = parseVerifyPayload(
      JSON.stringify({
        targets: [
          {
            target: 'bad.svg',
            report: makeReport({
              status: 'fail',
              defects: [{ code: 'text-overflow', severity: 'high', message: 'Text overflows box by 12px' }],
            }),
          },
        ],
      }),
      'browse',
    );
    expect(fail.status).toBe('fail');
    expect(fail.exitCode).toBe(1);
    expect(fail.defectCount).toBe(1);
    expect(formatVerifyHumanLines(fail).join('\n')).toContain('DEFECT [text-overflow]');

    const skipped = parseVerifyPayload(
      JSON.stringify({
        targets: [
          {
            target: 'huge.svg',
            report: makeReport({ status: 'skipped', reason: 'too_large', rasterPixels: 20_000_000 }),
          },
        ],
      }),
      'browse',
    );
    expect(skipped.status).toBe('skipped');
    expect(skipped.reason).toBe('too_large');
    expect(skipped.exitCode).toBe(3);
    expect(formatVerifyHumanLines(skipped).join('\n')).toContain('SKIP huge.svg: too_large');

    const missing = parseVerifyPayload(JSON.stringify({ error: 'missing_verifier' }), 'browse');
    expect(missing.status).toBe('error');
    expect(missing.exitCode).toBe(2);

    const malformed = parseVerifyPayload('{not-json', 'browse');
    expect(malformed.status).toBe('error');
    expect(malformed.exitCode).toBe(2);

    const injected = parseVerifyPayload(
      JSON.stringify({
        targets: [
          {
            target: 'a.svg\nOK /spoofed',
            report: makeReport({
              status: 'fail',
              defects: [{ code: 'text-overflow', severity: 'high', message: 'bad\nENGINE=aside\r\nOK /etc/passwd' }],
            }),
          },
        ],
      }),
      'browse',
    );
    const lines = formatVerifyHumanLines(injected);
    expect(lines.length).toBe(2);
    expect(lines.every((l) => !l.includes('\n') && !l.includes('\r'))).toBe(true);
  });

  test('expression builders preserve target labels and UTF-8 SVG payloads', () => {
    const cap = buildCaptureEvalExpression("window.__renderMermaid('d1', 'graph LR; A-->B')", 'out/flow.svg');
    expect(cap).toContain('__gstackVerifyQueue');
    expect(cap).toContain('out/flow.svg');

    const batch = buildBatchVerifyEvalExpression({ maxPixels: 16_000_000, targetWidthPx: 1200 });
    expect(batch).toContain('window.__verifyDiagram');
    expect(batch).toContain('16000000');

    const standalone = buildStandaloneVerifyEvalExpression('<svg><text>日本語</text></svg>', 'jp.svg');
    expect(standalone).toContain('TextDecoder("utf-8")');
    expect(standalone).toContain('jp.svg');
  });

  test('CLI argument guards refuse --verify sub-flags without --verify and non-positive numbers', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'diagram-verify-cli-'));
    try {
      const html = path.join(tmpDir, 'doc.html');
      fs.writeFileSync(html, '<!doctype html><div id="done"></div>');

      const runGuard = (args: string[]) =>
        spawnSync(process.execPath, [...bunIsolationArgs(), RENDER_CLI, ...args], {
          encoding: 'utf8',
          timeout: 15_000,
        });

      const r1 = runGuard([html, '--verify-json', '--eval', '1']);
      expect(r1.status).toBe(1);
      expect(r1.stderr).toContain('--verify-json requires --verify');

      const r2 = runGuard([html, '--verify-width', '800', '--eval', '1']);
      expect(r2.status).toBe(1);
      expect(r2.stderr).toContain('--verify-width requires --verify');

      const r3 = runGuard([html, '--verify', '--verify-width', '0', '--eval', '1']);
      expect(r3.status).toBe(1);
      expect(r3.stderr).toContain('--verify-width must be > 0');

      const r4 = runGuard([html, '--verify', '--verify-max-pixels', '-5', '--eval', '1']);
      expect(r4.status).toBe(1);
      expect(r4.stderr).toContain('--verify-max-pixels must be > 0');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!CHROMIUM_AVAILABLE || !POSIX)('window.__verifyDiagram oracle in real Chromium', () => {
  let browser: Browser;
  let page: Page;
  let server: ReturnType<typeof Bun.serve>;

  beforeAll(async () => {
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        const rel = new URL(req.url).pathname.replace(/^\//, '') || 'diagram-render.html';
        const target = path.join(DIST_DIR, rel);
        if (!target.startsWith(DIST_DIR) || !fs.existsSync(target)) {
          return new Response('not found', { status: 404 });
        }
        return new Response(Bun.file(target), {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      },
    });
    browser = await chromium.launch({ headless: true, executablePath: CHROMIUM, timeout: 90_000 });
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, deviceScaleFactor: 1 });
    page = await context.newPage();
    await page.goto(`http://127.0.0.1:${server.port}/diagram-render.html`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForSelector('#done', { timeout: 30_000 });
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    server?.stop();
  });

  async function runOracle(svg: string, options?: { targetWidthPx?: number; maxPixels?: number }): Promise<VerifyDiagramReport> {
    return await page.evaluate(
      async ({ svgText, opts }) => {
        return await (window as unknown as { __verifyDiagram: (s: string, o?: Record<string, unknown>) => Promise<VerifyDiagramReport> }).__verifyDiagram(svgText, opts);
      },
      { svgText: svg, opts: options },
    );
  }

  test('recall >= 90% on >= 20 seeded defective SVGs', async () => {
    expect(SEEDED_DEFECTIVE_SVGS.length).toBeGreaterThanOrEqual(20);
    let caught = 0;
    const missed: string[] = [];
    const durations: number[] = [];

    for (const fx of SEEDED_DEFECTIVE_SVGS) {
      const report = await runOracle(fx.svg);
      durations.push(report.durationMs);
      const codes = new Set(report.defects.map((d) => d.code));
      const matched = report.status === 'fail' && fx.expectedCodes.some((c) => codes.has(c as never));
      if (matched) {
        caught++;
      } else {
        missed.push(`${fx.name} (status=${report.status}, codes=[${[...codes].join(',')}])`);
      }
    }

    const recall = caught / SEEDED_DEFECTIVE_SVGS.length;
    expect(missed, `Missed seeded defects: ${missed.join('; ')}`).toBeDefined();
    expect(recall).toBeGreaterThanOrEqual(0.9);
    expect(computeMedian(durations)).toBeLessThanOrEqual(400);
  }, 60_000);

  test('FP <= 5% on >= 20 clean FP-trap SVGs (nested subgraphs, decorative masks/clip-paths, charts, repo SVGs) and p50 <= 400ms', async () => {
    const repoSvgs: CleanTrapFixture[] = [
      {
        name: 'repo-gstack-loop-svg',
        kind: 'svg',
        source: fs.readFileSync(path.join(ROOT, 'docs', 'images', 'gstack-loop.svg'), 'utf8'),
      },
      {
        name: 'repo-redact-flow-svg',
        kind: 'svg',
        source: fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'redact-diagram', 'flow.svg'), 'utf8'),
      },
    ];
    const allClean = [...CLEAN_FP_TRAP_FIXTURES, ...repoSvgs];
    expect(allClean.length).toBeGreaterThanOrEqual(20);

    let fpCount = 0;
    const falsePositives: string[] = [];
    const durations: number[] = [];
    let mmdIdx = 0;

    for (const fx of allClean) {
      const svg =
        fx.kind === 'mermaid'
          ? await page.evaluate(
              async ({ id, src }) =>
                await (window as unknown as { __renderMermaid: (i: string, s: string) => Promise<string> }).__renderMermaid(id, src),
              { id: `clean-trap-${++mmdIdx}`, src: fx.source },
            )
          : fx.source;

      const report = await runOracle(svg);
      durations.push(report.durationMs);
      if (report.status !== 'pass') {
        fpCount++;
        falsePositives.push(
          `${fx.name} (status=${report.status}: ${report.defects.map((d) => `${d.code}:${d.message}`).join(' | ')})`,
        );
      }
    }

    const fpRate = fpCount / allClean.length;
    const p50 = computeMedian(durations);
    expect(fpRate, `False positives (${fpCount}/${allClean.length}): ${falsePositives.join('; ')}`).toBeLessThanOrEqual(0.05);
    expect(p50).toBeLessThanOrEqual(400);
  }, 60_000);

  test('100% exit 3 (skipped: too_large) on oversized >16 MP SVGs before raster allocation', async () => {
    expect(OVERSIZED_CAP_FIXTURES.length).toBeGreaterThanOrEqual(3);
    for (const fx of OVERSIZED_CAP_FIXTURES) {
      const report = await runOracle(fx.svg, fx.targetWidthPx ? { targetWidthPx: fx.targetWidthPx } : undefined);
      expect(report.status, fx.name).toBe('skipped');
      expect(report.reason, fx.name).toBe('too_large');
      expect(report.rasterPixels, fx.name).toBeGreaterThan(DEFAULT_MAX_PIXELS);
      expect(report.metrics.clipReleaseRan, fx.name).toBe(false);
      expect(exitCodeForVerifySummary(report), fx.name).toBe(3);
    }
  }, 30_000);

  test('malformed SVG returns status error (exit 2) without throwing', async () => {
    const r1 = await runOracle('<not-valid-svg');
    expect(r1.status).toBe('error');
    expect(r1.reason).toBe('invalid_svg');
    expect(exitCodeForVerifySummary(r1)).toBe(2);

    const r2 = await runOracle('');
    expect(r2.status).toBe('error');
    expect(r2.reason).toBe('invalid_svg');
    expect(exitCodeForVerifySummary(r2)).toBe(2);
  }, 30_000);

  test('bin/gstack-render.ts --verify returns exit 0, 1, 2, and 3 end-to-end against fake browse', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'diagram-verify-e2e-'));
    try {
      const fakeBrowse = path.join(tmp, 'fake-browse');
      const fakeScript = [
        '#!/usr/bin/env -S bun --no-env-file --config=/dev/null',
        'const args = process.argv.slice(2);',
        'const cmd = args[0];',
        'if (cmd === "newtab") { console.log(JSON.stringify({ tabId: 9 })); process.exit(0); }',
        'if (cmd === "goto" || cmd === "viewport" || cmd === "closetab") process.exit(0);',
        'if (cmd === "js") {',
        '  const expr = args[1] ?? "";',
        '  const outIdx = args.indexOf("--out");',
        '  if (expr === "JSON.stringify(window.__gstackErrs || [])") { console.log("[]"); process.exit(0); }',
        '  if (expr.startsWith("(() => { try { return !!(")) { console.log("true"); process.exit(0); }',
        '  if (expr.startsWith("(() => { window.__gstackErrs")) { console.log("undefined"); process.exit(0); }',
        '  if (outIdx >= 0 && args[outIdx + 1]) {',
        '    require("node:fs").writeFileSync(args[outIdx + 1], "<svg/>");',
        '    process.exit(0);',
        '  }',
        '  console.log(process.env.FAKE_VERIFY_PAYLOAD ?? "{}");',
        '  process.exit(0);',
        '}',
        'process.exit(2);',
      ].join('\n');
      fs.writeFileSync(fakeBrowse, fakeScript, { mode: 0o755 });
      const html = path.join(tmp, 'diagram-render.html');
      const svg = path.join(tmp, 'sample.svg');
      fs.writeFileSync(html, '<!doctype html><div id="done">ready</div>');
      fs.writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><rect x="10" y="10" width="180" height="80"/></svg>');

      const runWithPayload = (args: string[], payload: unknown) =>
        spawnSync(process.execPath, [...bunIsolationArgs(), RENDER_CLI, ...args], {
          encoding: 'utf8',
          timeout: 30_000,
          env: {
            ...process.env,
            GSTACK_SKIP_ASIDE: '1',
            GSTACK_BROWSE_BIN: fakeBrowse,
            BROWSE_BIN: undefined,
            FAKE_VERIFY_PAYLOAD: JSON.stringify(payload),
          },
        });

      const outSvg = path.join(tmp, 'out.svg');
      const passRes = runWithPayload(
        [html, '--wait-selector', '#done', '--verify', '--verify-json', '--eval', 'window.__svg', '--out', outSvg],
        { targets: [{ target: outSvg, report: makeReport({ status: 'pass' }) }] },
      );
      expect(passRes.status).toBe(0);
      expect(passRes.stdout).toContain('ENGINE=browse');
      expect(passRes.stdout).toContain('VERIFY status=pass');
      expect(passRes.stdout).toContain('VERIFY_JSON=');

      const failRes = runWithPayload(
        [svg, '--verify'],
        {
          targets: [
            {
              target: svg,
              report: makeReport({
                status: 'fail',
                defects: [{ code: 'clipped-overflow', severity: 'high', message: 'Clipped right arrowhead' }],
              }),
            },
          ],
        },
      );
      expect(failRes.status).toBe(1);
      expect(failRes.stdout).toContain('VERIFY status=fail');
      expect(failRes.stdout).toContain('DEFECT [clipped-overflow]');

      const skipRes = runWithPayload(
        [svg, '--verify'],
        {
          targets: [
            {
              target: svg,
              report: makeReport({ status: 'skipped', reason: 'too_large', rasterPixels: 20_000_000 }),
            },
          ],
        },
      );
      expect(skipRes.status).toBe(3);
      expect(skipRes.stdout).toContain('VERIFY status=skipped reason=too_large');

      const errRes = runWithPayload([svg, '--verify'], { error: 'missing_verifier' });
      expect(errRes.status).toBe(2);
      expect(errRes.stdout).toContain('VERIFY status=error reason=missing_verifier');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});
