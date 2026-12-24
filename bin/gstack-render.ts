#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * gstack-render — render a local HTML file, or a page at an http(s) address,
 * through a browser: Aside when it is running, otherwise gstack's own headless browser (the browse daemon).
 *
 *   bun run ~/.claude/skills/gstack/bin/gstack-render.ts <file.html|http(s)://...> [options] [steps...]
 *
 * Options
 *   --serve-root <dir>        directory served over loopback (default: the file's dir)
 *   --wait-selector <sel>     wait until this selector is attached before any step
 *   --wait-expr <js>          wait until this expression is truthy before any step
 *   --wait-timeout <ms>       budget for --wait-selector / --wait-expr (default 30000)
 *   --timeout <ms>            whole-render budget (default 120000; Aside caps a script at 120s)
 *   --quiet                   on failure, suppress the transcript tail (ENGINE=, OK, EVAL and
 *                             PAGE_ERRORS lines always print)
 *   --verify                  opt-in SVG geometry + staged overflow-release clipping check
 *                             (exits 0 pass, 1 defects found, 2 error, 3 skipped: too_large >16 MP)
 *   --verify-width <px>       target raster width for --verify (requires --verify)
 *   --verify-max-pixels <n>   pixel cap for --verify before exit 3 skipped: too_large (default 16000000)
 *   --verify-json             emit VERIFY_JSON=<json> alongside VERIFY lines (requires --verify)
 *
 * Steps (run in the order given; repeatable)
 *   --pdf <out.pdf> [--paper letter|a4|... | --paper-in WxH] [--margin <len>] [--margin-top <len>] ...
 *                   [--header <html>] [--footer <html>] [--page-numbers] [--tagged] [--outline]
 *                   [--print-background] [--prefer-css-page-size] [--landscape] [--wait-pagedjs]
 *   --screenshot <out> [--width <px> [--height <px>]] [--selector <css>] [--viewport-only] [--jpeg [--quality <n>]]
 *   --eval <js> [--out <file>]    evaluate in the page (promises awaited); with --out the result is
 *                                 written to the file (strings verbatim, data: URLs decoded to bytes,
 *                                 anything else as JSON); without --out it is printed as EVAL <i>: ...
 *
 *   --screens                 on its own: the whole page at phone (390x844) and desktop (1440x900)
 *                             size, one full-width picture per screen, in a new temporary folder.
 *                             A page that needs more pictures than --timeout allows is an error.
 *                             A single picture of a long page is shrunk until nobody can read it.
 *
 * Output: `ENGINE=aside|browse` first (the engine that actually rendered — Aside
 * dying mid-run falls back to gstack's own browser), then one `OK <path>` line per
 * artifact, then, fenced between `═══ BEGIN/END UNTRUSTED WEB CONTENT ═══` lines
 * because they are page-controlled text, `EVAL <i>: <text>` for inline evals and
 * `PAGE_ERRORS=[...]` when the page logged errors; exit 0. On failure:
 * `ERROR: ...`, exit 1. When NEITHER browser is
 * available the first line is `NEEDS_ASIDE` / `ASIDE_NOT_RUNNING` (the BROWSER
 * SETUP contract) and the error names both remedies: open Aside, or build
 * gstack's browser with ./setup (GSTACK_BROWSE_BIN / BROWSE_BIN override the
 * fallback binary).
 *
 * The file's directory is served on 127.0.0.1 for the duration of the render
 * (Aside refuses file:// URLs; the daemon gets the same origin so relative
 * fetches behave identically) — relative <img>/<script>/<link> paths inside
 * that directory resolve; anything outside it does not.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  pickEngine, render, renderTmpDir, lengthToInches, paperInches, PAGE_NUMBER_FOOTER,
  type RenderSpec, type RenderStep, type PdfStepOptions,
} from '../lib/aside-render';
import type { VerifyDiagramOptions, VerifyTargetInput } from '../lib/diagram-verify';

const USAGE = 'usage: gstack-render <file.html|file.svg|URL> [--serve-root DIR] [--wait-selector SEL] [--wait-expr JS] [--wait-timeout MS] [--timeout MS] [--quiet] [--verify [--verify-width PX] [--verify-max-pixels N] [--verify-json]] (--screens | --pdf OUT [pdf opts] | --screenshot OUT [--width N [--height N]] [--selector CSS] [--viewport-only] [--jpeg [--quality N]] | --eval JS [--out FILE])...';

const argv = process.argv.slice(2);
const hasVerifyArg = argv.some((a) => a === '--verify' || a.startsWith('--verify-'));

function usage(msg?: string): never {
  if (msg) console.error(`ERROR: ${msg}`);
  console.error(USAGE);
  process.exit(hasVerifyArg ? 2 : 1);
}

function emitUntrustedBlock(lines: string[]): void {
  if (lines.length === 0) return;
  console.log('═══ BEGIN UNTRUSTED WEB CONTENT ═══');
  for (const l of lines) console.log(l);
  console.log('═══ END UNTRUSTED WEB CONTENT ═══');
}
if (argv[0] === '-h' || argv[0] === '--help') { console.log(USAGE); process.exit(0); }
if (argv.length === 0) usage();
const isUrl = /^https?:\/\//i.test(argv[0]);
const file = isUrl ? argv[0] : path.resolve(argv[0]);
const spec: RenderSpec = { file, steps: [] };
let quiet = false;
let verify = false;
let screens = false;
let verifyJson = false;
const verifyOpts: VerifyDiagramOptions = {};
let verifySubFlagSeen: string | null = null;
let i = 1;
const take = (flag: string): string => {
  const v = argv[++i];
  if (v === undefined) usage(`${flag} needs a value`);
  return v;
};
// A flag that wants a number: NaN would fire a timer immediately or silently
// drop a width, so refuse anything that is not a finite number.
const num = (flag: string): number => {
  const v = Number(take(flag));
  if (!Number.isFinite(v)) usage(`${flag} wants a number, got ${argv[i]}`);
  return v;
};
let current: RenderStep | null = null;
const commit = () => {
  if (current) {
    if (current.kind === 'screenshot' && current.height !== undefined && current.width === undefined) {
      usage('--height requires --width');
    }
    spec.steps.push(current);
  }
  current = null;
};
const pdfOf = (): PdfStepOptions => {
  if (!current || current.kind !== 'pdf') usage('pdf option given before --pdf');
  current.options ??= {};
  return current.options;
};
const shotOf = () => {
  if (!current || current.kind !== 'screenshot') usage('screenshot option given before --screenshot');
  return current;
};

for (; i < argv.length; i++) {
  const a = argv[i];
  switch (a) {
    case '--serve-root': spec.serveRoot = path.resolve(take(a)); break;
    case '--wait-selector': (spec.waitFor ??= {}).selector = take(a); break;
    case '--wait-expr': (spec.waitFor ??= {}).expression = take(a); break;
    case '--wait-timeout': (spec.waitFor ??= {}).timeoutMs = num(a); break;
    case '--timeout': spec.timeoutMs = num(a); break;
    case '--quiet': quiet = true; break;
    case '--verify': verify = true; break;
    case '--screens': screens = true; break;
    case '--verify-width': {
      verifySubFlagSeen ??= a;
      const w = num(a);
      if (w <= 0) usage('--verify-width must be > 0');
      verifyOpts.targetWidthPx = w;
      break;
    }
    case '--verify-max-pixels': {
      verifySubFlagSeen ??= a;
      const p = num(a);
      if (p <= 0) usage('--verify-max-pixels must be > 0');
      verifyOpts.maxPixels = Math.round(p);
      break;
    }
    case '--verify-json': verifySubFlagSeen ??= a; verifyJson = true; break;
    case '--pdf': commit(); current = { kind: 'pdf', out: path.resolve(take(a)), options: {} }; break;
    case '--screenshot': commit(); current = { kind: 'screenshot', out: path.resolve(take(a)) }; break;
    case '--eval': commit(); current = { kind: 'eval', expression: take(a) }; break;
    case '--out': {
      if (!current || current.kind !== 'eval') usage('--out belongs to --eval');
      current.out = path.resolve(take(a)); break;
    }
    // pdf options
    case '--paper': {
      const p = paperInches(take(a));
      if (!p) usage(`unknown paper format ${argv[i]}`);
      const o = pdfOf(); [o.paperWidth, o.paperHeight] = p; break;
    }
    case '--paper-in': {
      const m = take(a).match(/^([0-9.]+)x([0-9.]+)$/i);
      if (!m) usage('--paper-in wants WxH in inches, e.g. 8.5x11');
      const o = pdfOf(); o.paperWidth = Number(m[1]); o.paperHeight = Number(m[2]); break;
    }
    case '--margin': { const v = lengthToInches(take(a)); const o = pdfOf(); o.marginTop = o.marginRight = o.marginBottom = o.marginLeft = v; break; }
    case '--margin-top': pdfOf().marginTop = lengthToInches(take(a)); break;
    case '--margin-right': pdfOf().marginRight = lengthToInches(take(a)); break;
    case '--margin-bottom': pdfOf().marginBottom = lengthToInches(take(a)); break;
    case '--margin-left': pdfOf().marginLeft = lengthToInches(take(a)); break;
    case '--header': { const o = pdfOf(); o.displayHeaderFooter = true; o.headerTemplate = take(a); o.footerTemplate ??= '<div></div>'; break; }
    case '--footer': { const o = pdfOf(); o.displayHeaderFooter = true; o.footerTemplate = take(a); o.headerTemplate ??= '<div></div>'; break; }
    case '--page-numbers': {
      const o = pdfOf(); o.displayHeaderFooter = true; o.headerTemplate ??= '<div></div>';
      o.footerTemplate = PAGE_NUMBER_FOOTER;
      break;
    }
    case '--tagged': pdfOf().generateTaggedPDF = true; break;
    case '--outline': pdfOf().generateDocumentOutline = true; break;
    case '--print-background': pdfOf().printBackground = true; break;
    case '--prefer-css-page-size': pdfOf().preferCSSPageSize = true; break;
    case '--landscape': pdfOf().landscape = true; break;
    case '--wait-pagedjs': pdfOf().waitForPagedJs = true; break;
    // screenshot options
    case '--width': {
      const s = shotOf();
      const w = num(a);
      if (w <= 0) usage('--width must be > 0');
      s.width = w;
      break;
    }
    case '--height': {
      const s = shotOf();
      const h = num(a);
      if (h <= 0) usage('--height must be > 0');
      s.height = h;
      break;
    }
    case '--selector': shotOf().selector = take(a); break;
    case '--viewport-only': shotOf().fullPage = false; break;
    case '--jpeg': shotOf().type = 'jpeg'; break;
    case '--quality': shotOf().quality = num(a); break;
    default: usage(`unknown argument ${a}`);
  }
}
commit();
if (verifySubFlagSeen && !verify) usage(`${verifySubFlagSeen} requires --verify`);
if (screens && (verify || spec.steps.length > 0)) usage('--screens is used on its own, without other steps or --verify');
const isSvgInput = !isUrl && file.toLowerCase().endsWith('.svg');
if (verify && isSvgInput && spec.steps.length > 0) {
  usage('standalone .svg --verify does not accept --pdf, --screenshot, or --eval steps');
}
const standaloneSvgVerify = verify && isSvgInput && spec.steps.length === 0;
if (!standaloneSvgVerify && !screens && spec.steps.length === 0) {
  usage('no steps given (--screens, --pdf, --screenshot, or --eval)');
}

const engine = pickEngine();
if (!engine.engine) {
  console.log(engine.probe.reason);
  console.error(`ERROR: ${engine.error}`);
  process.exit(verify ? 2 : 1);
}

const SCREENS = [{ name: 'phone', width: 390, height: 844 }, { name: 'desktop', width: 1440, height: 900 }];
/** Neighbouring pictures share this many pixels, so a fixed header and a fixed bottom bar never hide a strip of the page. */
const SCREEN_OVERLAP = 200;
/** Time planned per picture; a page that needs more than the time limit is refused before the first one. */
const SCREEN_MS = 1_000;

/** Scroll the page through both sizes and keep one viewport picture per stop. */
async function renderScreens(): Promise<number> {
  const budget = spec.timeoutMs ?? 120_000;
  const deadline = Date.now() + budget;
  const failed = (r: { engine?: string; error?: string; stdout: string }): number => {
    const after = r.engine ? null : pickEngine();
    console.log(after && !after.engine ? after.probe.reason : `ENGINE=${r.engine ?? engine.engine}`);
    console.error(`ERROR: ${r.error}`);
    if (!quiet) console.error(r.stdout.trim().split('\n').slice(-12).join('\n'));
    return 1;
  };
  const pageHeight = '(document.scrollingElement ?? document.documentElement).scrollHeight';
  const at = (top: string, value: string) => `(async () => { await document.fonts.ready; window.scrollTo({ top: ${top}, behavior: 'instant' }); await new Promise((r) => setTimeout(r, 400)); return ${value}; })()`;
  const measured = await render({ ...spec, timeoutMs: budget, strictTimeout: true, steps: SCREENS.map(({ width, height }) => ({ kind: 'eval', width, height, expression: at(pageHeight, pageHeight) })) });
  if (!measured.ok) return failed(measured);
  const heights = SCREENS.map((_, s) => Number(measured.evals[s]));
  if (heights.some((h) => !(Number.isFinite(h) && h > 0))) return failed({ ...measured, error: 'could not measure the page height' });

  const lasts = SCREENS.map(({ height }, s) => Math.max(0, heights[s]! - height));
  const counts = SCREENS.map(({ height }, s) => 1 + Math.ceil(lasts[s]! / (height - SCREEN_OVERLAP)));
  const pictures = counts.reduce((a, b) => a + b, 0);
  const left = deadline - Date.now();
  if (pictures * SCREEN_MS > left) return failed({ ...measured, error: `the page is ${Math.max(...heights)} pixels tall and needs ${pictures} pictures, more than fit in ${Math.round(budget / 1000)} seconds. Shorten it for the check (fewer rows), or raise --timeout` });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-screens-'));
  const steps: RenderStep[] = SCREENS.flatMap(({ name, width, height }, s) => {
    return Array.from({ length: counts[s]! }, (_, n): RenderStep[] => [
      { kind: 'eval', width, height, expression: at(String(Math.min(lasts[s]!, n * (height - SCREEN_OVERLAP))), 'true') },
      { kind: 'screenshot', width, height, fullPage: false, out: path.join(dir, `${name}-${n + 1}.png`) },
    ]).flat();
  });
  const result = await render({ ...spec, timeoutMs: left, strictTimeout: true, steps });
  if (!result.ok) {
    fs.rmSync(dir, { recursive: true, force: true });
    return failed(result);
  }
  console.log(`ENGINE=${result.engine}`);
  for (const out of result.outputs) console.log(`OK ${out}`);
  const errs = result.stdout.match(/^PAGE_ERRORS=(.+)$/m)?.[1];
  if (errs && errs !== '[]') emitUntrustedBlock([`PAGE_ERRORS=${errs}`]);
  return 0;
}

if (screens) {
  const code = await renderScreens();
  if (code) process.exit(code);
} else if (standaloneSvgVerify) {
  const dv = await import('../lib/diagram-verify');
  const verified = await dv.verifySvgFile(file, { ...verifyOpts, timeoutMs: spec.timeoutMs });
  if (verified.summary.exitCode !== 0 && !verified.engine) {
    const after = pickEngine();
    if (!after.engine) {
      console.log(after.probe.reason);
      console.error(`ERROR: ${verified.renderError ?? after.error}`);
      process.exit(2);
    }
  }
  console.log(`ENGINE=${verified.engine ?? engine.engine}`);
  if (verified.renderError) console.error(`ERROR: ${verified.renderError}`);
  for (const line of dv.formatVerifySummaryLines(verified.summary)) console.log(line);
  const untrustedLines = [...dv.formatVerifyDetailLines(verified.summary)];
  if (verifyJson) untrustedLines.push(dv.formatVerifyJsonLine(verified.summary));
  emitUntrustedBlock(untrustedLines);
  if (verified.summary.exitCode !== 0) process.exit(verified.summary.exitCode);
} else {
  const dv = verify ? await import('../lib/diagram-verify') : null;
  const svgOutPaths: string[] = [];
  let fallbackTmpDir: string | null = null;
  let fallbackSvgPath: string | null = null;
  if (dv) {
    const seenSvgOuts = new Set<string>();
    for (const step of spec.steps) {
      if (step.kind === 'eval' && step.out && step.out.toLowerCase().endsWith('.svg')) {
        if (seenSvgOuts.has(step.out)) {
          usage(`duplicate --out path under --verify: ${step.out}`);
        }
        seenSvgOuts.add(step.out);
        svgOutPaths.push(step.out);
      }
    }
    if (svgOutPaths.length === 0) {
      try {
        fallbackTmpDir = fs.mkdtempSync(path.join(renderTmpDir(), 'verify-fallback-'));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.log(`ENGINE=${engine.engine}`);
        console.error(`ERROR: failed to create verification temp dir: ${msg}`);
        for (const line of dv.formatVerifySummaryLines(dv.makeErrorSummary(engine.engine, 'verify_io_error'))) console.log(line);
        process.exit(2);
      }
      fallbackSvgPath = path.join(fallbackTmpDir, 'window-svg.svg');
      spec.steps.push({
        kind: 'eval',
        expression: dv.WINDOW_SVG_READ_EXPR,
        out: fallbackSvgPath,
      });
    }
  }

  let exitCode = 0;
  try {
    const result = await render(spec);
    const after = !result.ok && !result.engine ? pickEngine() : null;
    if (after && !after.engine) {
      console.log(after.probe.reason);
      console.error(`ERROR: ${result.error ?? after.error}`);
      if (!quiet && result.stdout.trim()) console.error(result.stdout.trim().split('\n').slice(-12).join('\n'));
      exitCode = verify ? 2 : 1;
    } else if (!result.ok) {
      console.log(`ENGINE=${result.engine ?? engine.engine}`);
      console.error(`ERROR: ${result.error}`);
      if (!quiet) console.error(result.stdout.trim().split('\n').slice(-12).join('\n'));
      exitCode = verify ? 2 : 1;
    } else {
      // The engine is reported from the RESULT: render() may have fallen back to
      // gstack's own browser when Aside died mid-run, and this line must say so.
      console.log(`ENGINE=${result.engine ?? engine.engine}`);
      for (const out of result.outputs) {
        if (fallbackSvgPath && out === fallbackSvgPath) continue;
        console.log(`OK ${out}`);
      }
      // EVAL results, PAGE_ERRORS, and SVG-derived verify details are page-controlled
      // text: fenced like every other page read gstack relays, never instructions.
      const evalLines = Object.entries(result.evals).map(([idx, text]) => `EVAL ${idx}: ${text}`);
      const errs = result.stdout.match(/^PAGE_ERRORS=(.+)$/m)?.[1];
      if (errs && errs !== '[]') evalLines.push(`PAGE_ERRORS=${errs}`);

      if (dv) {
        const targets: VerifyTargetInput[] = [];
        let readError: string | null = null;
        try {
          if (svgOutPaths.length > 0) {
            for (const outPath of svgOutPaths) {
              targets.push({
                target: outPath,
                svg: fs.existsSync(outPath) ? fs.readFileSync(outPath, 'utf8') : '',
              });
            }
          } else if (fallbackSvgPath && fs.existsSync(fallbackSvgPath)) {
            const rawSvg = fs.readFileSync(fallbackSvgPath, 'utf8');
            if (rawSvg.trim()) targets.push({ target: 'window.__svg', svg: rawSvg });
          }
        } catch (err) {
          readError = err instanceof Error ? err.message : String(err);
        }
        const verified = readError
          ? {
              summary: dv.makeErrorSummary(result.engine ?? engine.engine, 'svg_read_failed'),
              renderError: `failed to read rendered SVG output: ${readError}`,
            }
          : await dv.verifySvgTargets(targets, { ...verifyOpts, timeoutMs: spec.timeoutMs });
        if (verified.renderError) console.error(`ERROR: ${verified.renderError}`);
        for (const line of dv.formatVerifySummaryLines(verified.summary)) console.log(line);
        const untrustedLines = [...evalLines, ...dv.formatVerifyDetailLines(verified.summary)];
        if (verifyJson) untrustedLines.push(dv.formatVerifyJsonLine(verified.summary));
        emitUntrustedBlock(untrustedLines);
        if (verified.summary.exitCode !== 0) exitCode = verified.summary.exitCode;
      } else {
        emitUntrustedBlock(evalLines);
      }
    }
  } finally {
    if (fallbackTmpDir) fs.rmSync(fallbackTmpDir, { recursive: true, force: true });
  }
  if (exitCode !== 0) process.exit(exitCode);
}
