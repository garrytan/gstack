/**
 * lib/aside-render.ts — the local-HTML renderer for make-pdf, diagrams, and
 * design previews: Aside first, gstack's own browse daemon as the fallback.
 *
 * Pure pins run everywhere; the live Aside render runs only where Aside is
 * installed and open (macOS dev machines); the live fallback render runs
 * wherever a browse binary resolves (Linux CI builds one via build:gates).
 */
import { describe, test, expect, beforeAll, afterAll, setDefaultTimeout, spyOn } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import {
  buildRenderScript, lengthToInches, paperInches, renderWithAside, RENDER_SENTINEL,
  resolveBrowseBin, browsePdfPayload, browseScreenshotArgs, renderWithBrowse, NO_BROWSER,
  serveDir, pickEngine, SAFE_TMP_DIR, MAX_INLINE_JS_CHARS, noBrowserHelp, NO_BROWSER_HELP,
  type RenderSpec, type RenderResult, type AsideProbe, type EngineChoice,
} from '../lib/aside-render';
import { validateReadPath } from '../browse/src/path-security';
import { asideAvailable } from './helpers/aside-available';

// The engine choice is cached for the whole process, and several test files share one: leave the real choice behind, not a fake binary.
afterAll(() => { pickEngine(true); });

const LIVE_HTML = '<!doctype html><title>Live Probe</title><h1>Hello</h1><div id="done"></div><script>window.__v = "x".repeat(200000)</script>';

describe('aside-render: option mapping', () => {
  test('lengths convert to inches (CDP unit)', () => {
    expect(lengthToInches('1in')).toBe(1);
    expect(lengthToInches('25.4mm')).toBeCloseTo(1, 6);
    expect(lengthToInches('2.54cm')).toBeCloseTo(1, 6);
    expect(lengthToInches('72pt')).toBe(1);
    expect(lengthToInches('96px')).toBe(1);
    expect(lengthToInches(48)).toBe(0.5);
    expect(lengthToInches(undefined)).toBeUndefined();
    expect(() => lengthToInches('1 furlong')).toThrow();
  });

  test('paper formats resolve case-insensitively', () => {
    expect(paperInches('Letter')).toEqual([8.5, 11]);
    expect(paperInches('a4')![0]).toBeCloseTo(8.27, 2);
    expect(paperInches('tabloid')).toEqual([11, 17]);
    expect(paperInches('napkin')).toBeUndefined();
  });
});

describe('aside-render: generated script follows the Aside contract', () => {
  const script = buildRenderScript('http://127.0.0.1:1/x.html', {
    file: '/x.html',
    waitFor: { selector: '#done', expression: 'window.ready' },
    steps: [
      { kind: 'pdf', out: '/tmp/a.pdf', options: { paperWidth: 8.5, paperHeight: 11, generateTaggedPDF: true, headerTemplate: '<b>h</b>', displayHeaderFooter: true, waitForPagedJs: true } },
      { kind: 'screenshot', out: '/tmp/m.jpg', width: 375, type: 'jpeg', quality: 60 },
      { kind: 'screenshot', out: '/tmp/el.png', selector: '#hero' },
      { kind: 'eval', expression: 'window.__svg', out: '/tmp/d.svg' },
      { kind: 'eval', expression: 'document.title' },
    ],
  });

  test('opens about:blank, installs the console hook, then loads with waitUntil load', () => {
    expect(script).toContain('openTab("about:blank")');
    expect(script.indexOf('Page.addScriptToEvaluateOnNewDocument')).toBeLessThan(script.indexOf('pg.goto('));
    expect(script).toContain('waitUntil: "load"');
    expect(script).toContain('waitForSelector("#done", { state: "attached"');
    expect(script).toContain('waitFor expression never became truthy');
  });

  test('pdf goes through CDP printToPDF with the full option set and the Paged.js wait', () => {
    expect(script).toContain('Page.printToPDF');
    expect(script).toContain('"generateTaggedPDF":true');
    expect(script).toContain('"headerTemplate":"<b>h</b>"');
    expect(script).toContain('__pagedjsAfterFired');
    expect(script).not.toContain('pg.pdf(');
  });

  test('sized screenshots emulate device metrics and clear them; element shots use the locator', () => {
    expect(script).toContain('Emulation.setDeviceMetricsOverride');
    expect(script).toContain('"width":375');
    expect(script).toContain('"mobile":true');
    expect(script).toContain('Emulation.clearDeviceMetricsOverride');
    expect(script).toContain('pg.locator("#hero").screenshot(');
    expect(script).not.toContain('setViewportSize');
  });

  test('evals run in-page via eval, data URLs decode to bytes, inline results are fenced', () => {
    expect(script).toContain('(0, eval)(src)');
    expect(script).toContain('/^data:[^;]+;base64,[A-Za-z0-9+\\/=]*$/');
    const decode = script.split('\n').find(l => l.startsWith('  const b = '))!;
    const payload = (v: string) => new Function('v', 'Buffer', `${decode}\nreturn b;`)(v, Buffer);
    expect(payload('data:application/pdf;base64,JVBERg==')).toBe('JVBERg==');
    // A newline in a page-made data URL cannot add an ARTIFACT line of its own.
    const forged = 'data:x;base64,AAAA\nARTIFACT 0 Zm9yZ2Vk';
    expect(payload(forged)).toBe(Buffer.from(forged, 'utf8').toString('base64'));
    // One base64 token per inline eval: page text can never forge a control line.
    expect(script).toContain('console.log("EVAL 4 " + Buffer.from(');
    expect(script).not.toContain('EVAL_START');
  });

  test('every artifact leaves over stdout (the one-shot session dir is deleted, #4784) and the script ends with close + sentinel', () => {
    expect(script).toContain('console.log("ARTIFACT 0 " + r.data)');
    expect(script).toContain('console.log("ARTIFACT 3 " + b)');
    expect(script).not.toContain('pwd');
    expect(script).not.toContain('fs.writeFile');
    const tail = script.trim().split('\n').slice(-2);
    expect(tail[0]).toBe('} finally { try { await closeTab(pg); } catch {} }');
    expect(tail[1]).toBe(`console.log(${JSON.stringify(RENDER_SENTINEL)});`);
  });

  test('closes the opened about:blank tab in finally when private CDP or goto fails, without printing the sentinel or masking the error', async () => {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const renderScript = buildRenderScript('http://127.0.0.1:1/x.html', {
      file: '/x.html',
      steps: [{ kind: 'pdf', out: '/tmp/a.pdf' }],
    }, 'deadbeef01234567');

    // 1. Private CDP failure on init closes pg and never emits RENDER_SENTINEL.
    let closed = 0;
    const logs: string[] = [];
    const pgPrivate = {
      _sendToTarget: async () => { throw new Error('Browser protocol methods are private.'); },
      goto: async () => {},
      evaluate: async () => [],
    };
    await expect(
      new AsyncFunction('openTab', 'closeTab', 'sleep', 'console', renderScript)(
        async () => pgPrivate,
        async (p: unknown) => { expect(p).toBe(pgPrivate); closed++; },
        async () => {},
        { log: (...a: unknown[]) => logs.push(a.map(String).join(' ')) },
      ),
    ).rejects.toThrow('Browser protocol methods are private.');
    expect(closed).toBe(1);
    expect(logs.join('\n')).toContain('GSTACK_BRIDGE_UNAVAILABLE deadbeef01234567');
    expect(logs.join('\n')).not.toContain(RENDER_SENTINEL);

    // 2. If closeTab itself rejects, the original bridge error still propagates.
    await expect(
      new AsyncFunction('openTab', 'closeTab', 'sleep', 'console', renderScript)(
        async () => pgPrivate,
        async () => { throw new Error('closeTab failed'); },
        async () => {},
        { log: () => {} },
      ),
    ).rejects.toThrow('Browser protocol methods are private.');
  });

  test('rejects height without width and non-positive viewport dimensions while preserving width-only 4:3 and explicit WxH', () => {
    expect(() => buildRenderScript('http://127.0.0.1:1/x.html', {
      file: '/x.html',
      steps: [{ kind: 'screenshot', out: '/tmp/h.png', height: 360 }],
    })).toThrow('height requires width');
    expect(() => buildRenderScript('http://127.0.0.1:1/x.html', {
      file: '/x.html',
      steps: [{ kind: 'eval', expression: '1', height: 360 }],
    })).toThrow('height requires width');
    expect(() => buildRenderScript('http://127.0.0.1:1/x.html', {
      file: '/x.html',
      steps: [{ kind: 'screenshot', out: '/tmp/w0.png', width: 0 }],
    })).toThrow('width must be a positive number');
    expect(() => buildRenderScript('http://127.0.0.1:1/x.html', {
      file: '/x.html',
      steps: [{ kind: 'screenshot', out: '/tmp/h0.png', width: 800, height: 0 }],
    })).toThrow('height must be a positive number');

    const widthOnly = buildRenderScript('http://127.0.0.1:1/x.html', {
      file: '/x.html',
      steps: [{ kind: 'screenshot', out: '/tmp/w.png', width: 800 }],
    });
    expect(widthOnly).toContain('"width":800,"height":600');

    const explicit = buildRenderScript('http://127.0.0.1:1/x.html', {
      file: '/x.html',
      steps: [{ kind: 'screenshot', out: '/tmp/wh.png', width: 800, height: 360 }],
    });
    expect(explicit).toContain('"width":800,"height":360');
  });
});

/** The same spec both engines must satisfy: PDF, sized JPEG, eval-to-file (200KB string + data URL), inline eval. */
async function liveRoundTrip(engine: 'aside' | 'browse', renderFn: typeof renderWithAside): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${engine}-render-live-`));
  fs.writeFileSync(path.join(dir, 'doc.html'), LIVE_HTML);
  try {
    const out = await renderFn({
      file: path.join(dir, 'doc.html'),
      waitFor: { selector: '#done', expression: 'window.__v.length === 200000' },
      steps: [
        { kind: 'pdf', out: path.join(dir, 'out.pdf'), options: { paperWidth: 8.5, paperHeight: 11, generateTaggedPDF: true, printBackground: true, displayHeaderFooter: true, headerTemplate: '<div></div>', footerTemplate: '<div style="font-size:8pt">f</div>' } },
        { kind: 'screenshot', out: path.join(dir, 'm.jpg'), width: 375, type: 'jpeg', quality: 50 },
        { kind: 'eval', expression: 'window.__v', out: path.join(dir, 'v.txt') },
        { kind: 'eval', expression: 'document.title' },
        { kind: 'eval', expression: '"data:application/octet-stream;base64," + btoa("hello")', out: path.join(dir, 'bytes.bin') },
      ],
      timeoutMs: 90_000,
    });
    expectOk(out);
    expect(out.engine).toBe(engine);
    expect(out.outputs).toEqual([path.join(dir, 'out.pdf'), path.join(dir, 'm.jpg'), path.join(dir, 'v.txt'), path.join(dir, 'bytes.bin')]);
    expect(fs.readFileSync(path.join(dir, 'out.pdf')).subarray(0, 4).toString()).toBe('%PDF');
    expect(fs.readFileSync(path.join(dir, 'm.jpg')).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8])); // JPEG SOI
    expect(fs.statSync(path.join(dir, 'v.txt')).size).toBe(200000);
    expect(fs.readFileSync(path.join(dir, 'bytes.bin'), 'utf8')).toBe('hello'); // data URL decoded to bytes
    expect(out.evals[3]).toBe('Live Probe');
    expect(out.stdout).toMatch(/^PAGE_ERRORS=\[\]$/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** `--wait-expr` is poll-until-truthy: an expression that THROWS until its object exists must not fail the render. */
async function lateReadiness(engine: 'aside' | 'browse', renderFn: typeof renderWithAside): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${engine}-render-late-`));
  fs.writeFileSync(path.join(dir, 'late.html'), '<!doctype html><title>Late</title><body><script>setTimeout(() => { window.later = { ok: true }; }, 800);</script></body>');
  try {
    const out = await renderFn({ file: path.join(dir, 'late.html'), waitFor: { expression: 'window.later.ok', timeoutMs: 10_000 }, steps: [{ kind: 'eval', expression: 'document.title' }], timeoutMs: 60_000 });
    expectOk(out);
    expect(out.engine).toBe(engine);
    expect(out.evals[0]).toBe('Late');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('aside-render: live render (needs the Aside app)', () => {
  test.skipIf(!asideAvailable())('renders a served HTML file to PDF, screenshot, and eval outputs', () => liveRoundTrip('aside', renderWithAside), 120_000);
  test.skipIf(!asideAvailable())('--wait-expr polls through a throwing expression until it becomes truthy', () => lateReadiness('aside', renderWithAside), 60_000);
});

describe('aside-render: browse fallback — binary resolution', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-resolve-'));
  afterAll(() => fs.rmSync(home, { recursive: true, force: true }));
  const fakeBin = (root: string, rel: string): string => {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '#!/bin/sh\necho fake\n', { mode: 0o755 });
    return p;
  };
  const rootA = path.join(home, 'a');
  const rootB = path.join(home, 'b');
  const builtA = fakeBin(rootA, 'browse/dist/browse');
  const builtB = fakeBin(rootB, 'browse/dist/browse');
  const override = fakeBin(home, 'elsewhere/browse');
  const legacy = fakeBin(home, 'legacy/browse');
  const empty = path.join(home, 'empty');
  fs.mkdirSync(empty);
  const noPath = { PATH: '' };

  test('GSTACK_BROWSE_BIN wins, then BROWSE_BIN, then the first root with browse/dist/browse', () => {
    expect(resolveBrowseBin({ ...noPath, GSTACK_BROWSE_BIN: override, BROWSE_BIN: legacy }, [rootA])).toBe(override);
    expect(resolveBrowseBin({ ...noPath, BROWSE_BIN: legacy }, [rootA])).toBe(legacy);
    expect(resolveBrowseBin(noPath, [rootA, rootB])).toBe(builtA);
    expect(resolveBrowseBin(noPath, [empty, rootB])).toBe(builtB);
  });

  test('an override that does not exist falls through (main parity); nothing anywhere is null, never a throw', () => {
    expect(resolveBrowseBin({ ...noPath, GSTACK_BROWSE_BIN: path.join(home, 'nope') }, [rootA])).toBe(builtA);
    expect(resolveBrowseBin(noPath, [empty])).toBeNull();
    expect(resolveBrowseBin({ ...noPath, GSTACK_BROWSE_BIN: '   ' }, [empty])).toBeNull();
  });

  test('the find-browse shim is consulted when a root has no built binary', () => {
    const rootC = path.join(home, 'c');
    const shim = path.join(rootC, 'browse/bin/find-browse');
    fs.mkdirSync(path.dirname(shim), { recursive: true });
    fs.writeFileSync(shim, `#!/bin/sh\necho ${builtB}\n`, { mode: 0o755 });
    expect(resolveBrowseBin(noPath, [rootC])).toBe(builtB);
  });

  test.skipIf(process.platform === 'win32')('a PATH browse that links to another program (Debian xdg-open) is not gstack\'s', () => {
    const binDir = path.join(home, 'path-bin');
    fs.mkdirSync(binDir, { recursive: true });
    const xdg = fakeBin(binDir, 'xdg-open');
    fs.symlinkSync(xdg, path.join(binDir, 'browse'));
    expect(resolveBrowseBin({ PATH: binDir }, [empty])).toBeNull();
    const realDir = path.join(home, 'path-real');
    fakeBin(realDir, 'browse');
    expect(resolveBrowseBin({ PATH: realDir }, [empty])).toBe(path.join(realDir, 'browse'));
    const linkDir = path.join(home, 'path-link');
    fs.mkdirSync(linkDir, { recursive: true });
    fs.symlinkSync(builtA, path.join(linkDir, 'browse'));
    expect(resolveBrowseBin({ PATH: linkDir }, [empty])).toBe(path.join(linkDir, 'browse'));
  });

  test('directories are never "executables"', () => {
    const rootD = path.join(home, 'd');
    fs.mkdirSync(path.join(rootD, 'browse/dist/browse'), { recursive: true });
    expect(resolveBrowseBin(noPath, [rootD])).toBeNull();
  });
});

describe('aside-render: browse fallback — command builders (pure)', () => {
  test('pdf payload: CDP inches → browse string lengths, empty header/footer slots filled, flags mapped by name', () => {
    const p = browsePdfPayload({
      paperWidth: 8.5, paperHeight: 11, marginTop: 1, marginRight: 0, marginBottom: 0.5, marginLeft: 0,
      displayHeaderFooter: true, footerTemplate: '<i>f</i>',
      generateTaggedPDF: true, generateDocumentOutline: true, printBackground: true, preferCSSPageSize: true, waitForPagedJs: true,
    }, '/tmp/x/out.pdf');
    expect(p).toEqual({
      output: '/tmp/x/out.pdf', width: '8.5in', height: '11in',
      marginTop: '1in', marginRight: '0in', marginBottom: '0.5in', marginLeft: '0in',
      headerTemplate: '<div></div>', footerTemplate: '<i>f</i>',
      tagged: true, outline: true, printBackground: true, preferCSSPageSize: true, toc: true,
    });
  });

  test('pdf payload: no header/footer unless displayHeaderFooter; landscape swaps width/height (Letter when unset)', () => {
    expect(browsePdfPayload({ paperWidth: 8.5, paperHeight: 11, headerTemplate: '<b>h</b>' }, 'o.pdf')).toEqual({ output: 'o.pdf', width: '8.5in', height: '11in' });
    expect(browsePdfPayload({ paperWidth: 8.5, paperHeight: 11, landscape: true }, 'o.pdf')).toEqual({ output: 'o.pdf', width: '11in', height: '8.5in' });
    expect(browsePdfPayload({ landscape: true }, 'o.pdf')).toEqual({ output: 'o.pdf', width: '11in', height: '8.5in' });
    expect(browsePdfPayload({}, 'o.pdf')).toEqual({ output: 'o.pdf' });
  });

  test('screenshot args: full page by default, --viewport for viewport-only, --selector for element shots, path last', () => {
    expect(browseScreenshotArgs({ kind: 'screenshot', out: '/x/a.png' }, '/tmp/w/gstack-render-0.png')).toEqual(['screenshot', '/tmp/w/gstack-render-0.png']);
    expect(browseScreenshotArgs({ kind: 'screenshot', out: '/x/a.png', fullPage: false }, '/tmp/w/s.png')).toEqual(['screenshot', '--viewport', '/tmp/w/s.png']);
    expect(browseScreenshotArgs({ kind: 'screenshot', out: '/x/a.png', selector: '#hero' }, '/tmp/w/s.png')).toEqual(['screenshot', '--selector', '#hero', '/tmp/w/s.png']);
  });

  test('renderWithBrowse with no binary reports the no-browser error without touching the filesystem', async () => {
    const r = await renderWithBrowse({ file: '/nonexistent/x.html', steps: [] }, null);
    expect(r.ok).toBe(false);
    expect(r.engine).toBe('browse');
    expect(r.error?.startsWith(NO_BROWSER)).toBe(true);
    expect(r.error).toContain('./setup');
  });

  test('renderWithAside refuses height without width before spawning Aside', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aside-height-only-'));
    const html = path.join(dir, 'doc.html');
    fs.writeFileSync(html, '<!doctype html><title>Doc</title>');
    try {
      const r = await renderWithAside({ file: html, steps: [{ kind: 'screenshot', out: path.join(dir, 'h.png'), height: 360 }] });
      expect(r.ok).toBe(false);
      expect(r.engine).toBe('aside');
      expect(r.error).toContain('height requires width');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('staged browse eval script paths under SAFE_TMP_DIR satisfy validateReadPath on every platform', () => {
    const checkDir = fs.mkdtempSync(path.join(SAFE_TMP_DIR, 'gstack-render-browse-'));
    const checkFile = path.join(checkDir, 'eval-0.js');
    try {
      fs.writeFileSync(checkFile, '1 + 1', 'utf8');
      expect(() => validateReadPath(checkFile)).not.toThrow();
    } finally {
      fs.rmSync(checkDir, { recursive: true, force: true });
    }
  });
});

describe('aside-render: live fallback render (needs a browse binary)', () => {
  const bin = resolveBrowseBin();
  // A binary on disk is not a reachable daemon: warm it up first (the first
  // command auto-starts the server) and skip, never fail, when it cannot come
  // up — a cold daemon is an environment fact, not a renderer defect. Listing
  // tabs must not navigate the active tab: another shard may be rendering in it.
  let daemonUp = false;
  if (bin) {
    for (let attempt = 0; attempt < 2 && !daemonUp; attempt++) {
      const r = spawnSync(bin, ['tabs'], { encoding: 'utf8', timeout: 90_000 });
      daemonUp = r.status === 0;
    }
    if (!daemonUp) console.warn('[aside-render] browse daemon did not come up after two attempts — live fallback cases skipped');
  }
  test.skipIf(!bin || !daemonUp)("renders the same spec through gstack's own browser", () => liveRoundTrip('browse', (spec) => renderWithBrowse(spec, bin)), 180_000);
  test.skipIf(!bin || !daemonUp)('--wait-expr polls through a throwing expression until it becomes truthy (Aside parity)', () => lateReadiness('browse', (spec) => renderWithBrowse(spec, bin)), 60_000);
});

// ─── Hermetic fixtures: fake `aside` / `browse` executables ──────────────────
//
// Bun resolves a bare command name against the PATH the process STARTED with
// whenever a spawn carries no `env` option (verified on Bun 1.3.10: mutating
// process.env.PATH does not make a fake visible to spawnSync or Bun.spawn).
// probeAside() and the `aside repl` spawn inside renderWithAside() are exactly
// such spawns, so those cases run in a short-lived `bun` driver whose env.PATH
// names a temp bin dir (the pattern test/claude-provider-keychain.test.ts uses).
// Everything that takes the binary as an argument (renderWithBrowse) or a deps
// seam (pickEngine) runs in-process. The fakes are /bin/sh scripts.

const HERMETIC = process.platform !== 'win32';
const LIB = path.resolve(import.meta.dir, '../lib/aside-render.ts');
/** Enough PATH for the fakes' own sed/sleep/printf — never the operator's real bin dirs. */
const SYSTEM_PATH = '/usr/bin:/bin';
const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');
const NONCE_RE = /^http:\/\/127\.0\.0\.1:(\d+)\/([0-9a-f]{32})\/doc\.html$/;

function writeExecutable(file: string, body: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${body}`, { mode: 0o755 });
  return file;
}

/** A fake `aside` CLI: `--version` answers (or exits `versionExit` with stderr), `repl` runs `repl` with the script in $2; argv is appended to `log`. */
function writeFakeAside(binDir: string, opts: { version?: string; versionExit?: number; repl?: string; log?: string } = {}): string {
  const versionCase = opts.versionExit ? `echo "app not running" >&2; exit ${opts.versionExit}` : `echo ${JSON.stringify(opts.version ?? 'aside 1.26.0 (fake)')}`;
  const log = opts.log ? `printf '%s\\n' "$*" >> ${JSON.stringify(opts.log)}\n` : '';
  return writeExecutable(path.join(binDir, 'aside'), `${log}case "$1" in\n  --version) ${versionCase} ;;\n  repl) ${opts.repl ?? ':'} ;;\n  *) echo "fake aside: unknown $1" >&2; exit 2 ;;\nesac\n`);
}

type BrowseCmd = 'newtab' | 'goto' | 'js' | 'eval' | 'pdf' | 'viewport' | 'screenshot' | 'closetab';
/** What a healthy daemon CLI does for each subcommand the renderer issues (after `cmd="$1"; shift`). */
const BROWSE_DEFAULTS: Record<BrowseCmd, string> = {
  newtab: `echo '{"tabId":7}'`,
  goto: ':',
  js: `expr="$1"; shift; out=""
    while [ $# -gt 0 ]; do case "$1" in --out) out="$2"; shift ;; esac; shift; done
    if [ -n "$out" ]; then printf 'fake-eval-bytes' > "$out"
    elif [ "$expr" = "document.title" ]; then echo "Fake Title"
    else echo true; fi`,
  eval: `file="$1"; shift; out=""
    while [ $# -gt 0 ]; do case "$1" in --out) out="$2"; shift ;; esac; shift; done
    if [ ! -f "$file" ]; then echo "missing eval file: $file" >&2; exit 1; fi
    cp "$file" "$LOG.eval-copy"
    if [ -n "$out" ]; then printf 'fake-eval-file-bytes' > "$out"
    else echo "Fake Eval File Result"; fi`,
  pdf: `cat "$2" >> "$LOG.payloads"; echo >> "$LOG.payloads"
    out=$(sed -n 's/.*"output":"\\([^"]*\\)".*/\\1/p' "$2")
    printf '%%PDF-1.4 fake-browse-pdf' > "$out"`,
  viewport: ':',
  screenshot: `out=""
    while [ $# -gt 0 ]; do case "$1" in --viewport) ;; --selector|--tab-id) shift ;; *) out="$1" ;; esac; shift; done
    printf 'fake-browse-shot' > "$out"`,
  closetab: ':',
};

/** A fake `browse` CLI that appends every argv line to `log`; `overrides` replace a subcommand's body. */
function writeFakeBrowse(binDir: string, log: string, overrides: Partial<Record<BrowseCmd, string>> = {}): string {
  const cases = (Object.keys(BROWSE_DEFAULTS) as BrowseCmd[]).map((c) => `  ${c}) ${overrides[c] ?? BROWSE_DEFAULTS[c]} ;;`).join('\n');
  return writeExecutable(path.join(binDir, 'browse'), `LOG=${JSON.stringify(log)}\nprintf '%s\\n' "$*" >> "$LOG"\ncmd="$1"; shift\ncase "$cmd" in\n${cases}\n  *) echo "fake browse: unknown $cmd" >&2; exit 2 ;;\nesac\n`);
}

const readLines = (file: string): string[] => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
/** A failed render names its error and the browse transcript in the assertion, not a bare `false`. */
const expectOk = (r: RenderResult): void => {
  expect(r.error, `render failed: ${r.error}\n${r.stdout}`).toBeUndefined();
  expect(r.ok).toBe(true);
};

// These cases drive fakes and a loopback server; the subject is the CLI contract,
// not latency. Bun's 5s default once failed a CI run whose render was merely slow
// under a full six-shard load, so the budget is generous and hangs still fail.
setDefaultTimeout(30_000);

/** Check this render's staging directory, regardless of other renders using /tmp. */
async function renderCheckingCleanup(spec: RenderSpec, bin: string, renderFn = renderWithBrowse): Promise<RenderResult> {
  const workDirs: string[] = [];
  const mkdtemp = fs.mkdtempSync;
  // The renderer allocates before its first await. Observe that synchronous
  // call, then restore immediately so unrelated async work is never captured.
  const allocation = spyOn(fs, 'mkdtempSync').mockImplementation(((...args: Parameters<typeof fs.mkdtempSync>) => {
    const dir = mkdtemp(...args);
    if (args[0] === path.join(SAFE_TMP_DIR, 'gstack-render-browse-')) workDirs.push(dir.toString());
    return dir;
  }) as typeof fs.mkdtempSync);
  let pending: Promise<RenderResult>;
  try {
    pending = renderFn(spec, bin);
  } finally {
    allocation.mockRestore();
  }
  try {
    return await pending;
  } finally {
    // A changed allocation boundary must fail, not silently skip leak checks.
    expect(workDirs, 'expected to observe this render\'s staging directory').toHaveLength(1);
    for (const dir of workDirs) expect(fs.existsSync(dir), `render leaked staging directory: ${dir}`).toBe(false);
  }
}

/** The subprocess driver: one job per process, so the module's engine cache and the spawn-time PATH are both under the test's control. */
function writeDriver(dir: string): string {
  const driver = path.join(dir, 'driver.ts');
  fs.writeFileSync(driver, `const M = await import(${JSON.stringify(LIB)});
const job = JSON.parse(process.argv[2]);
let out;
if (job.fn === 'probeAside') out = M.probeAside(job.timeoutMs, job.platform);
else if (job.fn === 'renderWithAside') out = await M.renderWithAside(job.spec);
else if (job.fn === 'render') {
  if (job.primeAside) M.pickEngine(true, { probe: () => ({ ok: true, version: 'fake-aside' }) });
  const results = [];
  const renderDeps = job.noBrowse ? { resolveBin: () => null } : {};
  for (let i = 0; i < (job.repeat ?? 1); i++) results.push(await M.render(job.spec, renderDeps));
  out = { results, chosenAfter: M.pickEngine() };
}
// Exit explicitly: runProc leaves its giveUp/exit-code timers armed after a render, which keeps this process alive for up to timeoutMs + 20s.
await Bun.write(Bun.stdout, 'RESULT ' + JSON.stringify(out) + '\\n');
process.exit(0);
`);
  return driver;
}

function runDriver<T>(driver: string, job: Record<string, unknown>, opts: { binDir?: string; env?: Record<string, string> } = {}): T {
  const env: Record<string, string> = { ...(process.env as Record<string, string>), PATH: opts.binDir ? `${opts.binDir}:${SYSTEM_PATH}` : SYSTEM_PATH };
  for (const k of ['GSTACK_SKIP_ASIDE', 'GSTACK_BROWSE_BIN', 'BROWSE_BIN', 'GSTACK_RENDER_SLACK_MS']) delete env[k]; // the operator's shell must not steer the fakes
  Object.assign(env, opts.env ?? {});
  // process.execPath: an absolute bun, since the child PATH deliberately omits the operator's bin dirs. cwd is the temp dir so no repo .env is auto-loaded.
  const r = spawnSync(process.execPath, [driver, JSON.stringify(job)], { encoding: 'utf8', timeout: 60_000, cwd: path.dirname(driver), env });
  const line = (r.stdout ?? '').split('\n').find((l) => l.startsWith('RESULT '));
  if (r.status !== 0 || !line) throw new Error(`driver failed (status ${r.status}): ${r.stderr}\n${r.stdout}`);
  return JSON.parse(line.slice('RESULT '.length)) as T;
}

describe.skipIf(!HERMETIC)('aside-render: probeAside classifies a fake CLI the way the skills\' bash probe does', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aside-probe-'));
  const bin = path.join(tmp, 'bin');
  const log = path.join(tmp, 'aside-argv.log');
  let driver: string;
  beforeAll(() => { fs.mkdirSync(bin); driver = writeDriver(tmp); });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const probe = (env?: Record<string, string>, platform = 'darwin'): AsideProbe => {
    fs.rmSync(log, { force: true });
    return runDriver<AsideProbe>(driver, { fn: 'probeAside', timeoutMs: 5_000, platform }, { binDir: bin, env });
  };

  test('no `aside` on PATH → NEEDS_ASIDE (install it), never "not running"', () => {
    fs.rmSync(path.join(bin, 'aside'), { force: true });
    const r = probe();
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('NEEDS_ASIDE');
    expect(r.detail).toContain('not on PATH');
  });

  test('`aside --version` exiting non-zero → ASIDE_NOT_RUNNING with the exit code and the CLI\'s own stderr', () => {
    writeFakeAside(bin, { versionExit: 1, log });
    const r = probe();
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('ASIDE_NOT_RUNNING');
    expect(r.detail).toContain('`aside --version` exited 1');
    expect(r.detail).toContain('app not running');
    expect(readLines(log)).toEqual(['--version']); // repl is never attempted once --version fails
  });

  test('a CLI that answers --version but whose repl prints nothing → ASIDE_NOT_RUNNING ("no answer")', () => {
    writeFakeAside(bin, { repl: ':', log });
    const r = probe();
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('ASIDE_NOT_RUNNING');
    expect(r.detail).toBe('no answer from the Aside app');
  });

  test('a repl that answers without the READY marker → ASIDE_NOT_RUNNING carrying the CLI\'s text', () => {
    writeFakeAside(bin, { repl: 'echo "Cannot connect to the Aside app"', log });
    const r = probe();
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('ASIDE_NOT_RUNNING');
    expect(r.detail).toBe('Cannot connect to the Aside app');
  });

  test('repl printing ASIDE_READY <dir> → ok with the trimmed --version string; the probe runs the exact READY expression', () => {
    writeFakeAside(bin, { version: 'aside 1.26.0 (fake)', repl: 'echo "ASIDE_READY /Users/x/Library/Aside/session-1"', log });
    const r = probe();
    expect(r).toEqual({ ok: true, version: 'aside 1.26.0 (fake)' });
    expect(readLines(log)).toEqual(['--version', 'repl console.log("ASIDE_READY " + pwd)']);
  });

  test('GSTACK_SKIP_ASIDE=1 → NEEDS_ASIDE regardless, and the CLI is never invoked', () => {
    writeFakeAside(bin, { repl: 'echo "ASIDE_READY /x"', log });
    const r = probe({ GSTACK_SKIP_ASIDE: '1' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('NEEDS_ASIDE');
    expect(r.detail).toContain('GSTACK_SKIP_ASIDE=1');
    expect(fs.existsSync(log)).toBe(false);
  });

  test.each(['linux', 'win32'])('on %s → NEEDS_ASIDE naming the platform, and the CLI is never invoked, even when one is on PATH (#2864)', platform => {
    writeFakeAside(bin, { repl: 'echo "ASIDE_READY /x"', log });
    const r = probe(undefined, platform);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('NEEDS_ASIDE');
    expect(r.detail).toBe(`Aside is macOS-only (this is ${platform})`);
    expect(fs.existsSync(log)).toBe(false);
  });

  test('GSTACK_SKIP_ASIDE=1 keeps precedence over the platform check', () => {
    const r = probe({ GSTACK_SKIP_ASIDE: '1' }, 'linux');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.detail).toContain('GSTACK_SKIP_ASIDE=1');
  });
});

describe.skipIf(!HERMETIC)('aside-render: serveDir — loopback server contract (nonce, containment, no listings)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'serve-root-'));
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'serve-elsewhere-'));
  const NONCE = '0123456789abcdef'.repeat(2);
  beforeAll(() => {
    fs.writeFileSync(path.join(root, 'ok.html'), '<h1>ok</h1>');
    fs.mkdirSync(path.join(root, 'sub'));
    fs.writeFileSync(path.join(root, 'sub', 'inner.html'), '<p>inner</p>');
    fs.writeFileSync(path.join(elsewhere, 'secret.txt'), 'SECRET');
    fs.symlinkSync(path.join(elsewhere, 'secret.txt'), path.join(root, 'leak.html'));
    fs.symlinkSync(elsewhere, path.join(root, 'leakdir'));
    fs.symlinkSync(path.join(root, 'ok.html'), path.join(root, 'alias.html'));
  });
  afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(elsewhere, { recursive: true, force: true }); });

  /** `nonce: null` lets serveDir mint its own. */
  async function withServer<T>(fn: (srv: { url: string; stop: () => void }, port: string) => Promise<T>, nonce: string | null = NONCE): Promise<T> {
    const srv = nonce === null ? serveDir(root) : serveDir(root, nonce);
    try { return await fn(srv, new URL(srv.url).port); } finally { srv.stop(); }
  }
  const status = async (url: string): Promise<number> => (await fetch(url)).status;

  test('serves a file under the nonce prefix and the URL is exactly host:port/<nonce>', () => withServer(async (srv, port) => {
    expect(srv.url).toBe(`http://127.0.0.1:${port}/${NONCE}`);
    const res = await fetch(`${srv.url}/ok.html`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('<h1>ok</h1>');
    expect(res.headers.get('content-type')).toContain('html');
    expect(await status(`${srv.url}/sub/inner.html`)).toBe(200);
  }));

  test('the default nonce is 32 hex chars and differs per server', () => withServer(async (a) => withServer(async (b) => {
    expect(a.url).toMatch(/\/[0-9a-f]{32}$/);
    expect(b.url).toMatch(/\/[0-9a-f]{32}$/);
    expect(a.url.slice(-32)).not.toBe(NONCE);
    expect(a.url.slice(-32)).not.toBe(b.url.slice(-32));
  }, null), null));

  test('without the nonce prefix (or with a wrong one) every path is 404, even a file that exists', () => withServer(async (srv, port) => {
    expect(await status(`http://127.0.0.1:${port}/ok.html`)).toBe(404);
    expect(await status(`http://127.0.0.1:${port}/${'f'.repeat(32)}/ok.html`)).toBe(404);
    expect(await status(`http://127.0.0.1:${port}/${NONCE}`)).toBe(404); // the nonce alone, no trailing slash
    expect(await status(`http://127.0.0.1:${port}/`)).toBe(404);
  }));

  test('encoded traversal never escapes the root (403/404, never 200)', () => withServer(async (srv, port) => {
    for (const p of ['a%2f..%2f..%2f..%2fetc%2fhostname', '..%2f..%2fetc%2fhostname', '%2e%2e%2f%2e%2e%2fetc%2fhostname', '..%2f']) {
      const s = await status(`${srv.url}/${p}`);
      expect([403, 404]).toContain(s);
    }
    // A literal `..` is collapsed by the URL parser before it is sent: the nonce falls off → 404.
    expect(await status(`http://127.0.0.1:${port}/${NONCE}/../../etc/hostname`)).toBe(404);
  }));

  test('malformed percent-encoding is a 400 and the server keeps serving afterwards', () => withServer(async (srv) => {
    expect(await status(`${srv.url}/%zz`)).toBe(400);
    expect(await status(`${srv.url}/ok%E0%A4%A.html`)).toBe(400);
    expect(await status(`${srv.url}/ok.html`)).toBe(200);
  }));

  test('a symlink that resolves outside the root is 403; one that stays inside is 200; a symlinked dir that escapes is 403', () => withServer(async (srv) => {
    expect(await status(`${srv.url}/leak.html`)).toBe(403);
    expect(await status(`${srv.url}/leakdir/secret.txt`)).toBe(403);
    const inside = await fetch(`${srv.url}/alias.html`);
    expect(inside.status).toBe(200);
    expect(await inside.text()).toBe('<h1>ok</h1>');
  }));

  test('directories (including the root) and missing files are 404 — never a listing', () => withServer(async (srv) => {
    expect(await status(`${srv.url}/sub`)).toBe(404);
    expect(await status(`${srv.url}/sub/`)).toBe(404);
    expect(await status(`${srv.url}/`)).toBe(404);
    expect(await status(`${srv.url}/missing.html`)).toBe(404);
  }));

  test('stop() closes the port: a request after stop is refused, not served', async () => {
    const url = await withServer(async (srv) => { expect(await status(`${srv.url}/ok.html`)).toBe(200); return srv.url; });
    await expect(fetch(`${url}/ok.html`)).rejects.toThrow();
  });
});

describe.skipIf(!HERMETIC)('aside-render: renderWithAside — stdout contract against a fake `aside`', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aside-fake-render-'));
  const bin = path.join(tmp, 'bin');
  const www = path.join(tmp, 'www');
  const session = path.join(tmp, 'session'); // stands in for Aside's sandbox pwd
  const scriptFile = path.join(tmp, 'script.txt');
  const doc = path.join(www, 'doc.html');
  const pdfOut = path.join(tmp, 'out', 'doc.pdf');
  const svgOut = path.join(tmp, 'out', 'nested', 'd.svg');
  let driver: string;
  beforeAll(() => {
    fs.mkdirSync(bin); fs.mkdirSync(www);
    fs.writeFileSync(doc, '<!doctype html><title>Doc</title>');
    driver = writeDriver(tmp);
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const spec: RenderSpec = {
    file: doc,
    steps: [
      { kind: 'pdf', out: pdfOut, options: { paperWidth: 8.5, paperHeight: 11 } },
      { kind: 'eval', expression: 'document.title' },
      { kind: 'eval', expression: 'window.__svg', out: svgOut },
    ],
    timeoutMs: 20_000,
  };
  /** Files a script saved in the session dir: Aside deletes them when the script ends, so they are never the artifact (#4784). */
  const leftovers = `mkdir -p ${JSON.stringify(session)}; printf '%%PDF-1.4 fake-aside-artifact' > ${JSON.stringify(path.join(session, 'gstack-render-0.pdf'))}; printf '<svg/>' > ${JSON.stringify(path.join(session, 'gstack-render-2.svg'))}`;
  /** What a real render script prints: one ARTIFACT line per file step. */
  const artifacts = `echo "ARTIFACT 0 ${b64('%PDF-1.4 fake-aside-artifact')}"; echo "ARTIFACT 2 ${b64('<svg/>')}"`;
  const record = `printf '%s' "$2" > ${JSON.stringify(scriptFile)}`;
  const render = (repl: string | null, s: RenderSpec = spec): RenderResult => {
    fs.rmSync(path.join(tmp, 'out'), { recursive: true, force: true });
    fs.rmSync(session, { recursive: true, force: true });
    fs.rmSync(scriptFile, { force: true });
    if (repl === null) fs.rmSync(path.join(bin, 'aside'), { force: true }); else writeFakeAside(bin, { repl });
    return runDriver<RenderResult>(driver, { fn: 'renderWithAside', spec: s }, { binDir: bin });
  };

  test('success: ARTIFACT lines are decoded to each step.out (nested dirs created) and base64 evals are decoded', () => {
    const r = render(`${record}; ${artifacts}; echo "EVAL 1 ${b64('Doc')}"; echo "PAGE_ERRORS=[]"; echo "${RENDER_SENTINEL}"`);
    expect(r.error).toBeUndefined();
    expectOk(r);
    expect(r.engine).toBe('aside');
    expect(r.outputs).toEqual([pdfOut, svgOut]);
    expect(fs.readFileSync(pdfOut, 'utf8')).toBe('%PDF-1.4 fake-aside-artifact');
    expect(fs.readFileSync(svgOut, 'utf8')).toBe('<svg/>');
    expect(r.evals).toEqual({ 1: 'Doc' });
    expect(r.stdout).toMatch(/^PAGE_ERRORS=\[\]$/m);
    expect(r.stdout).toContain(RENDER_SENTINEL);
  });

  test('the script handed to `aside repl` navigates to http://127.0.0.1:<port>/<32-hex nonce>/<file> and prints via CDP', () => {
    render(`${record}; ${artifacts}; echo "EVAL 1 ${b64('Doc')}"; echo "${RENDER_SENTINEL}"`);
    const script = fs.readFileSync(scriptFile, 'utf8');
    const goto = script.match(/await pg\.goto\("([^"]+)", \{ waitUntil: "load", timeout: 20000 \}\);/);
    expect(goto).not.toBeNull();
    expect(goto![1]).toMatch(NONCE_RE);
    expect(script).toContain('Page.printToPDF');
    expect(script).toContain(`console.log(${JSON.stringify(RENDER_SENTINEL)})`);
  });

  test('a script that throws ([error line, no sentinel) → "render script did not finish" with the bypass hint', () => {
    const r = render(`${artifacts}; echo "[error boom: waitForSelector timed out"`);
    expect(r.ok).toBe(false);
    expect(r.engine).toBe('aside');
    expect(r.error!.startsWith('render script did not finish:')).toBe(true);
    expect(r.error).toContain('[error boom: waitForSelector timed out');
    expect(r.error).toContain('GSTACK_SKIP_ASIDE=1');
    expect(r.outputs).toEqual([]);
    expect(fs.existsSync(pdfOut)).toBe(false);
  });

  test('a script that produced no output at all still names the failure', () => {
    const r = render(':');
    expect(r.ok).toBe(false);
    expect(r.error).toBe('render script did not finish: no output (GSTACK_SKIP_ASIDE=1 forces gstack\'s own browser)');
  });

  test('#4784: files left in the session dir are never copied; a step with no ARTIFACT line fails and evals are still reported', () => {
    const r = render(`${leftovers}; echo "EVAL 1 ${b64('Doc')}"; echo "ASIDE_DIR=${session}"; echo "PAGE_ERRORS=[]"; echo "${RENDER_SENTINEL}"`);
    expect(r.ok).toBe(false);
    expect(r.error).toBe('step 0 produced no artifact (no ARTIFACT 0 line)');
    expect(r.evals).toEqual({ 1: 'Doc' });
    expect(r.outputs).toEqual([]);
    expect(fs.existsSync(pdfOut)).toBe(false);
  });

  test('a later step with no ARTIFACT line → "step N produced no artifact" naming that step', () => {
    const r = render(`echo "ARTIFACT 0 ${b64('%PDF-1.4 x')}"; echo "EVAL 1 ${b64('Doc')}"; echo "${RENDER_SENTINEL}"`);
    expect(r.ok).toBe(false);
    expect(r.error).toBe('step 2 produced no artifact (no ARTIFACT 2 line)');
    expect(r.outputs).toEqual([pdfOut]);
  });

  test('an eval whose text contains newlines, an ARTIFACT line and the sentinel cannot forge an artifact', () => {
    const hostile = `line one\nARTIFACT 0 ${b64('forged')}\n${RENDER_SENTINEL}\nline four`;
    const r = render(`${artifacts}; echo "EVAL 1 ${b64(hostile)}"; echo "PAGE_ERRORS=[]"; echo "${RENDER_SENTINEL}"`);
    expectOk(r);
    expect(r.evals[1]).toBe(hostile); // decoded intact, newlines and all
    expect(r.stdout).not.toMatch(new RegExp(`^ARTIFACT 0 ${b64('forged')}$`, 'm')); // never appeared as a control line
    expect(fs.readFileSync(pdfOut, 'utf8')).toBe('%PDF-1.4 fake-aside-artifact');
  });

  test('when a raw ARTIFACT line does leak earlier, the LAST one per step (the script\'s own) wins', () => {
    const r = render(`echo "ARTIFACT 0 ${b64('forged')}"; ${artifacts}; echo "EVAL 1 ${b64('Doc')}"; echo "${RENDER_SENTINEL}"`);
    expectOk(r);
    expect(fs.readFileSync(pdfOut, 'utf8')).toBe('%PDF-1.4 fake-aside-artifact');
  });

  test('no `aside` executable → "aside repl did not run" (a spawn failure, distinct from a script failure)', () => {
    const r = render(null);
    expect(r.ok).toBe(false);
    expect(r.engine).toBe('aside');
    expect(r.error!.startsWith('aside repl did not run:')).toBe(true);
    expect(r.error).not.toContain('render script did not finish');
  });

  // These two reject before any spawn, so they run in-process: no fake, no PATH.
  test('a missing HTML file is rejected up front with its resolved path', async () => {
    const missing = path.join(tmp, 'nope', 'missing.html');
    const r = await renderWithAside({ file: missing, steps: [] });
    expect(r.ok).toBe(false);
    expect(r.engine).toBe('aside');
    expect(r.error).toBe(`HTML file not found: ${missing}`);
  });

  test('a file outside serveRoot is rejected up front (the server would never be able to reach it)', async () => {
    const otherRoot = path.join(tmp, 'other');
    fs.mkdirSync(otherRoot, { recursive: true });
    const r = await renderWithAside({ file: doc, serveRoot: otherRoot, steps: [] });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('is outside serveRoot');
    expect(r.error).toContain(otherRoot);
  });
});

describe.skipIf(!HERMETIC)('aside-render: renderWithBrowse — daemon CLI contract against a fake `browse`', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-fake-render-'));
  const bin = path.join(tmp, 'bin');
  const www = path.join(tmp, 'www');
  const log = path.join(tmp, 'browse-argv.log');
  const doc = path.join(www, 'doc.html');
  const outDir = path.join(tmp, 'out');
  beforeAll(() => {
    fs.mkdirSync(bin); fs.mkdirSync(www);
    fs.writeFileSync(doc, '<!doctype html><title>Doc</title>');
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const fake = (overrides: Partial<Record<BrowseCmd, string>> = {}): string => {
    fs.rmSync(log, { force: true }); fs.rmSync(`${log}.payloads`, { force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
    return writeFakeBrowse(bin, log, overrides);
  };
  const T = '--tab-id 7';

  test('cleanup remains verifiable when another render removes its staging directory', async () => {
    const sibling = fs.mkdtempSync(path.join(SAFE_TMP_DIR, 'gstack-render-browse-'));
    try {
      // Synchronize the other render's cleanup with our newtab command, so
      // this reproduces the shared-/tmp race without relying on timing.
      const b = fake({ newtab: `rmdir '${sibling.replaceAll("'", "'\\''")}'\necho '{"tabId":7}'` });
      const r = await renderCheckingCleanup({ file: doc, steps: [] }, b);
      expectOk(r);
      expect(fs.existsSync(sibling)).toBe(false);
    } finally {
      fs.rmSync(sibling, { recursive: true, force: true });
    }
  });

  test('cleanup leaves another render\'s new staging directory intact', async () => {
    const sibling = fs.mkdtempSync(path.join(SAFE_TMP_DIR, 'gstack-render-browse-'));
    fs.rmdirSync(sibling);
    try {
      const b = fake({ newtab: `mkdir '${sibling.replaceAll("'", "'\\''")}'\necho '{"tabId":7}'` });
      expectOk(await renderCheckingCleanup({ file: doc, steps: [] }, b));
      expect(fs.existsSync(sibling)).toBe(true);
    } finally {
      fs.rmSync(sibling, { recursive: true, force: true });
    }
  });

  test('cleanup check still rejects an owned staging directory leak', async () => {
    let leaked: string | undefined;
    try {
      await expect(renderCheckingCleanup({ file: doc, steps: [] }, 'unused', async () => {
        leaked = fs.mkdtempSync(path.join(SAFE_TMP_DIR, 'gstack-render-browse-'));
        return { ok: true, engine: 'browse', outputs: [], evals: {}, stdout: '' };
      })).rejects.toThrow('render leaked staging directory');
    } finally {
      if (leaked) fs.rmSync(leaked, { recursive: true, force: true });
    }
  });

  test('happy path: newtab → goto <nonce URL> → per-step CLI calls → closetab; artifacts copied, evals inline, work dir and server released', async () => {
    const b = fake();
    const r = await renderCheckingCleanup({
      file: doc,
      steps: [
        { kind: 'pdf', out: path.join(outDir, 'doc.pdf'), options: { paperWidth: 8.5, paperHeight: 11 } },
        { kind: 'screenshot', out: path.join(outDir, 'full.png') },
        { kind: 'eval', expression: 'window.__svg', out: path.join(outDir, 'nested', 'd.svg') },
        { kind: 'eval', expression: 'document.title' },
      ],
      timeoutMs: 20_000,
    }, b);
    expect(r.error).toBeUndefined();
    expectOk(r);
    expect(r.engine).toBe('browse');
    expect(r.outputs).toEqual([path.join(outDir, 'doc.pdf'), path.join(outDir, 'full.png'), path.join(outDir, 'nested', 'd.svg')]);
    expect(fs.readFileSync(path.join(outDir, 'doc.pdf'), 'utf8')).toBe('%PDF-1.4 fake-browse-pdf');
    expect(fs.readFileSync(path.join(outDir, 'full.png'), 'utf8')).toBe('fake-browse-shot');
    expect(fs.readFileSync(path.join(outDir, 'nested', 'd.svg'), 'utf8')).toBe('fake-eval-bytes');
    expect(r.evals).toEqual({ 3: 'Fake Title' });
    expect(r.stdout).toContain('$ browse newtab --json');
    expect(r.stdout).toMatch(/^PAGE_ERRORS=/m);

    const lines = readLines(log);
    expect(lines[0]).toBe('newtab --json');
    const goto = lines.find((l) => l.startsWith('goto '))!;
    expect(goto.endsWith(` ${T}`)).toBe(true);
    expect(goto.slice('goto '.length, -` ${T}`.length)).toMatch(NONCE_RE);
    expect(lines.some((l) => /^pdf --from-file \S+\/pdf-0\.json --tab-id 7$/.test(l))).toBe(true);
    expect(lines.some((l) => /^screenshot \/tmp\/gstack-render-browse-[^ ]+\/gstack-render-1\.png --tab-id 7$/.test(l))).toBe(true);
    expect(lines.some((l) => /^js window\.__svg --out \S+\/gstack-render-2\.svg --tab-id 7$/.test(l))).toBe(true);
    expect(lines.some((l) => l.startsWith('viewport '))).toBe(false); // un-sized shot: the daemon's viewport is left alone
    expect(lines.at(-1)).toBe('closetab 7');
    const payload = fs.readFileSync(`${log}.payloads`, 'utf8');
    expect(payload).toContain('"width":"8.5in"');
    expect(payload).toMatch(/"output":"\/tmp\/gstack-render-browse-[^"]+\/gstack-render-0\.pdf"/);
    await expect(fetch(goto.slice('goto '.length, -` ${T}`.length))).rejects.toThrow(); // loopback server stopped
  });

  test('`newtab --json` without a tabId → the named error, no closetab, no staging dir left in /tmp', async () => {
    const r = await renderCheckingCleanup({ file: doc, steps: [{ kind: 'eval', expression: '1' }] }, fake({ newtab: `echo '{"ok":true}'` }));
    expect(r.ok).toBe(false);
    expect(r.engine).toBe('browse');
    expect(r.error).toBe('browse newtab --json returned no tabId');
    expect(readLines(log)).toEqual(['newtab --json']);
  });

  test('a failing goto → "browse goto failed: <first stderr line>", the tab is still closed, /tmp is left clean', async () => {
    const r = await renderCheckingCleanup({ file: doc, steps: [{ kind: 'pdf', out: path.join(outDir, 'x.pdf') }] }, fake({ goto: 'echo "net::ERR_CONNECTION_REFUSED at http://127.0.0.1" >&2; echo "second line" >&2; exit 1' }));
    expect(r.ok).toBe(false);
    expect(r.error!.startsWith('browse goto failed:')).toBe(true);
    expect(r.error).toContain('net::ERR_CONNECTION_REFUSED');
    expect(r.error).not.toContain('second line');
    expect(r.outputs).toEqual([]);
    const lines = readLines(log);
    expect(lines.some((l) => l.startsWith('goto '))).toBe(true);
    expect(lines.at(-1)).toBe('closetab 7');
    expect(lines.some((l) => l.startsWith('pdf '))).toBe(false);
    expect(fs.existsSync(path.join(outDir, 'x.pdf'))).toBe(false);
  });

  test('a pdf step whose CLI call writes nothing → "step 0 produced no artifact"; later steps do not run', async () => {
    const r = await renderWithBrowse({ file: doc, steps: [{ kind: 'pdf', out: path.join(outDir, 'x.pdf') }, { kind: 'eval', expression: 'document.title' }] }, fake({ pdf: ':' }));
    expect(r.ok).toBe(false);
    expect(r.error!.startsWith('step 0 produced no artifact')).toBe(true);
    expect(r.error).toContain('gstack-render-0.pdf');
    expect(r.evals).toEqual({});
    expect(readLines(log).some((l) => l.startsWith('js document.title'))).toBe(false);
    expect(readLines(log).at(-1)).toBe('closetab 7');
  });

  test('large eval expressions route through `browse eval <file>` in SAFE_TMP_DIR (passing validateReadPath) and clean up temp files on success and failure', async () => {
    const atLimitExpr = '"' + 'a'.repeat(MAX_INLINE_JS_CHARS - 2) + '"';
    const overLimitExpr = '"' + 'b'.repeat(MAX_INLINE_JS_CHARS - 1) + '"';
    expect(atLimitExpr.length).toBe(MAX_INLINE_JS_CHARS);
    expect(overLimitExpr.length).toBe(MAX_INLINE_JS_CHARS + 1);
    const bigExpr = `(() => "${'x'.repeat(10_000)}")()`;
    const evalCopy = `${log}.eval-copy`;
    fs.rmSync(evalCopy, { force: true });

    const b = fake({
      eval: `file="$1"; shift; out=""
        while [ $# -gt 0 ]; do case "$1" in --out) out="$2"; shift ;; esac; shift; done
        if [ ! -f "$file" ]; then echo "missing eval file: $file" >&2; exit 1; fi
        # Prove per-call cleanup ran before this call: only the active eval-*.js file may exist in workDir.
        count=$(ls -1 "$(dirname "$file")"/eval-*.js 2>/dev/null | wc -l | tr -d ' ')
        if [ "$count" != "1" ]; then echo "expected 1 eval script in workDir, found $count" >&2; exit 1; fi
        printf '%s\n' "$file" >> "$LOG.eval-paths"
        cp "$file" "$LOG.eval-copy"
        if [ -n "$out" ]; then printf 'big-out-bytes' > "$out"
        else echo "Big Inline Result"; fi`,
    });
    fs.rmSync(`${log}.eval-paths`, { force: true });
    const outFile = path.join(outDir, 'big.txt');
    const r = await renderCheckingCleanup({
      file: doc,
      steps: [
        { kind: 'eval', expression: bigExpr },
        { kind: 'eval', expression: bigExpr, out: outFile },
        { kind: 'eval', expression: 'document.title' },
        { kind: 'eval', expression: atLimitExpr },
        { kind: 'eval', expression: overLimitExpr },
      ],
    }, b);
    expectOk(r);
    expect(r.evals).toEqual({ 0: 'Big Inline Result', 2: 'Fake Title', 3: 'true', 4: 'Big Inline Result' });
    expect(fs.readFileSync(outFile, 'utf8')).toBe('big-out-bytes');
    expect(fs.readFileSync(evalCopy, 'utf8')).toBe(overLimitExpr);

    const lines = readLines(log);
    const evalLines = lines.filter((l) => l.startsWith('eval '));
    expect(evalLines).toHaveLength(3);
    expect(evalLines[0]).toMatch(/^eval \S+\/eval-\d+\.js --tab-id 7$/);
    expect(evalLines[1]).toMatch(/^eval \S+\/eval-\d+\.js --out \S+\/gstack-render-1\.txt --tab-id 7$/);
    expect(evalLines[2]).toMatch(/^eval \S+\/eval-\d+\.js --tab-id 7$/);
    expect(lines.some((l) => l.startsWith('js document.title --tab-id 7'))).toBe(true);
    expect(lines.some((l) => l.startsWith(`js ${atLimitExpr} --tab-id 7`))).toBe(true);
    expect(lines.some((l) => l.startsWith('js ') && l.includes('x'.repeat(100)))).toBe(false);
    expect(lines.some((l) => l.startsWith('js ') && l.includes('b'.repeat(100)))).toBe(false);

    const evalPaths = readLines(`${log}.eval-paths`);
    expect(evalPaths).toHaveLength(3);
    for (const p of evalPaths) {
      expect(p.startsWith(path.join(SAFE_TMP_DIR, 'gstack-render-browse-'))).toBe(true);
      expect(fs.existsSync(p)).toBe(false);
    }

    // Failure path: temp script file and staging dir are still cleaned up and the tab is closed.
    fs.rmSync(`${log}.eval-paths`, { force: true });
    const failBin = fake({
      eval: `printf '%s\n' "$1" >> "$LOG.eval-paths"; echo "JS execution blocked: cookies were imported for another origin" >&2; exit 1`,
    });
    const failed = await renderCheckingCleanup({ file: doc, steps: [{ kind: 'eval', expression: bigExpr }] }, failBin);
    expect(failed.ok).toBe(false);
    expect(failed.error!.startsWith('browse eval refused:')).toBe(true);
    const failedPaths = readLines(`${log}.eval-paths`);
    expect(failedPaths).toHaveLength(1);
    expect(fs.existsSync(failedPaths[0])).toBe(false);
    expect(readLines(log).at(-1)).toBe('closetab 7');
  });

  test('transient or persisting EBUSY cleanup errors on eval-*.js or workDir never reject renderWithBrowse or mask eval results/errors', async () => {
    const bigExpr = `"${'z'.repeat(MAX_INLINE_JS_CHARS + 50)}"`;
    const realRm = fs.rmSync;
    const leakedDirs = new Set<string>();

    try {
    // Case 1: transient EBUSY on per-call eval-*.js only (workDir cleanup succeeds).
    {
      const spy = spyOn(fs, 'rmSync').mockImplementation((p, opts) => {
        if (/[\\/]eval-\d+\.js$/.test(String(p))) {
          throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
        }
        return realRm(p, opts);
      });
      try {
        const r = await renderWithBrowse({ file: doc, steps: [{ kind: 'eval', expression: bigExpr }] }, fake({ eval: 'echo "Locked Script OK"' }));
        expectOk(r);
        expect(r.evals).toEqual({ 0: 'Locked Script OK' });
        expect(r.stdout).toContain('eval script cleanup deferred: EBUSY: resource busy');
      } finally {
        spy.mockRestore();
      }
    }

    // Case 2: persisting EBUSY on both eval-*.js and outer workDir — must still resolve with ok:true and result.
    {
      const spy = spyOn(fs, 'rmSync').mockImplementation((p, opts) => {
        const s = String(p);
        if (s.includes('gstack-render-browse-')) {
          if (!/[\\/]eval-\d+\.js$/.test(s)) leakedDirs.add(s);
          throw Object.assign(new Error('EBUSY: dir locked'), { code: 'EBUSY' });
        }
        return realRm(p, opts);
      });
      try {
        const r = await renderWithBrowse({ file: doc, steps: [{ kind: 'eval', expression: bigExpr }] }, fake({ eval: 'echo "Persisted Lock OK"' }));
        expectOk(r);
        expect(r.evals).toEqual({ 0: 'Persisted Lock OK' });
        expect(r.stdout).toContain('eval script cleanup deferred: EBUSY: dir locked');
        expect(r.stdout).toContain('workDir cleanup failed: EBUSY: dir locked');
      } finally {
        spy.mockRestore();
      }
    }

    // Case 3: failing eval + persisting EBUSY on workDir — must preserve the original browse eval error.
    {
      const spy = spyOn(fs, 'rmSync').mockImplementation((p, opts) => {
        const s = String(p);
        if (s.includes('gstack-render-browse-')) {
          if (!/[\\/]eval-\d+\.js$/.test(s)) leakedDirs.add(s);
          throw Object.assign(new Error('EPERM: dir locked'), { code: 'EPERM' });
        }
        return realRm(p, opts);
      });
      try {
        const r = await renderWithBrowse(
          { file: doc, steps: [{ kind: 'eval', expression: bigExpr }] },
          fake({ eval: 'echo "JS execution blocked: cookies were imported for another origin" >&2; exit 1' }),
        );
        expect(r.ok).toBe(false);
        expect(r.error!.startsWith('browse eval refused:')).toBe(true);
        expect(r.stdout).toContain('workDir cleanup failed: EPERM: dir locked');
      } finally {
        spy.mockRestore();
      }
    }

    } finally {
      for (const d of leakedDirs) realRm(d, { recursive: true, force: true });
    }
  });

  test('"JS execution blocked" from the daemon → the cookie-import explanation with the $B stop remedy; the console hook degrades quietly', async () => {
    const r = await renderWithBrowse({ file: doc, steps: [{ kind: 'eval', expression: 'document.title' }] }, fake({ js: 'echo "JS execution blocked: cookies were imported for another origin" >&2; exit 1' }));
    expect(r.ok).toBe(false);
    expect(r.error!.startsWith('browse js refused:')).toBe(true);
    expect(r.error).toContain('imported cookies');
    expect(r.error).toContain('$B stop');
    expect(r.stdout).toContain('console hook unavailable:'); // best-effort bookkeeping, not a failure
    expect(readLines(log).at(-1)).toBe('closetab 7');
  });

  test('waitFor.selector that never attaches → "never attached" with the budget, after polling more than once', async () => {
    const r = await renderWithBrowse({ file: doc, waitFor: { selector: '#never', timeoutMs: 400 }, steps: [{ kind: 'eval', expression: 'document.title' }] }, fake({ js: 'echo false' }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain('waitFor selector never attached: #never');
    expect(r.error).toContain('(waited 400ms)');
    const polls = readLines(log).filter((l) => l.includes('document.querySelector("#never")'));
    expect(polls.length).toBeGreaterThanOrEqual(2);
    expect(readLines(log).some((l) => l.startsWith('js document.title'))).toBe(false); // steps never started
  });

  test('waitFor.expression that never becomes truthy → "never became truthy" naming the expression', async () => {
    const r = await renderWithBrowse({ file: doc, waitFor: { expression: 'window.ready', timeoutMs: 300 }, steps: [] }, fake({ js: 'echo false' }));
    expect(r.ok).toBe(false);
    expect(r.error).toBe('waitFor expression never became truthy: window.ready (waited 300ms)');
  });

  test('a sized screenshot sets the viewport (no --scale unless asked), shoots, then restores 1280x720', async () => {
    const r = await renderWithBrowse({ file: doc, steps: [{ kind: 'screenshot', out: path.join(outDir, 'm.png'), width: 375 }] }, fake());
    expectOk(r);
    expect(fs.readFileSync(path.join(outDir, 'm.png'), 'utf8')).toBe('fake-browse-shot');
    const lines = readLines(log);
    const set = lines.indexOf(`viewport 375x281 ${T}`); // 375 * 0.75 rounded, no --scale
    const shot = lines.findIndex((l) => /^screenshot \S+\/gstack-render-0\.png --tab-id 7$/.test(l));
    const restore = lines.indexOf(`viewport 1280x720 ${T}`);
    expect(set).toBeGreaterThan(-1);
    expect(shot).toBeGreaterThan(set);
    expect(restore).toBeGreaterThan(shot);
    expect(lines.filter((l) => l.startsWith('viewport ')).some((l) => l.includes('--scale'))).toBe(false);
  });

  test('deviceScaleFactor and an explicit height are passed through; jpeg type picks the .jpg staging name; the viewport-only flag rides along', async () => {
    const r = await renderWithBrowse({ file: doc, steps: [{ kind: 'screenshot', out: path.join(outDir, 'm.jpeg'), width: 375, height: 600, deviceScaleFactor: 2, type: 'jpeg', fullPage: false }] }, fake());
    expectOk(r);
    const lines = readLines(log);
    const dump = `browse argv log:\n${lines.join('\n')}\nrender stdout:\n${r.stdout}`;
    expect(lines, dump).toContain(`viewport 375x600 --scale 2 ${T}`);
    expect(lines.filter((l) => l.startsWith('screenshot ')), dump).toEqual(lines.filter((l) => /^screenshot --viewport \S+\/gstack-render-0\.jpg --tab-id 7$/.test(l)));
    expect(lines.filter((l) => l.startsWith('screenshot ')).length, dump).toBe(1);
    expect(lines.indexOf(`viewport 1280x720 ${T}`), dump).toBeGreaterThan(lines.indexOf(`viewport 375x600 --scale 2 ${T}`));
  });

  test('height without width fails fast before spawning browse (both screenshot and eval steps)', async () => {
    for (const step of [
      { kind: 'screenshot' as const, out: path.join(outDir, 'h.png'), fullPage: false, height: 360 },
      { kind: 'eval' as const, expression: 'document.title', height: 360 },
    ]) {
      const r = await renderWithBrowse({ file: doc, steps: [step] }, fake());
      expect(r.ok).toBe(false);
      expect(r.engine).toBe('browse');
      expect(r.error).toContain('height requires width');
      expect(readLines(log)).toEqual([]);
    }
  });

  test('a cold daemon ("Unable to connect" on the first newtab) is retried once and the render proceeds', async () => {
    // First call: the daemon is still booting. Second call: up. The marker file lives next to the argv log.
    const b = fake({ newtab: `if [ ! -f "$LOG.cold" ]; then : > "$LOG.cold"; echo '[browse] Unable to connect. Is the computer able to access the url?' >&2; exit 1; fi; echo '{"tabId":7}'` });
    const r = await renderWithBrowse({ file: doc, steps: [{ kind: 'eval', expression: 'document.title' }] }, b);
    expectOk(r);
    expect(readLines(log).filter((l) => l === 'newtab --json').length).toBe(2);
    expect(r.stdout).toContain('newtab: daemon not up yet — retrying once');
    expect(r.evals[0]).toBe('Fake Title');
  });

  // Value: protects=a lazy Capy install (Chromium skipped until first use) renders on the first call: Playwright's missing-browser launch
  //   error runs the checkout's gstack-browser-ensure once and retries newtab; fails_when=the render stops on "browse newtab failed: [browse]
  //   Starting server..." with the cause hidden; why_new=GST-1204 (gbrain-evals#317: gstack-pr-shots on a Capy machine); seam=bin/gstack-browser-ensure
  const MISSING = "echo '[browse] Starting server...' >&2; echo '\u2554\u2550 Looks like Playwright was just installed or updated. \u2557' >&2; echo \"launch: Executable doesn't exist at /x/chrome-headless-shell\" >&2; exit 1";
  const lazyCheckout = (ensureBody: string, installedNewtab = ''): { browse: string; ensureLog: string; marker: string } => {
    const root = fs.mkdtempSync(path.join(tmp, 'lazy-'));
    const dist = path.join(root, 'browse', 'dist');
    fs.mkdirSync(dist, { recursive: true });
    fs.mkdirSync(path.join(root, 'bin'));
    const ensureLog = path.join(root, 'ensure.log');
    const marker = path.join(root, 'chromium');
    writeExecutable(path.join(root, 'bin', 'gstack-browser-ensure'), 'printf "%s\\n" "$*" >> ' + JSON.stringify(ensureLog) + '\n' + ensureBody.replace('MARKER', JSON.stringify(marker)) + '\n');
    fs.rmSync(log, { force: true });
    const browse = writeFakeBrowse(dist, log, { newtab: 'if [ ! -f ' + JSON.stringify(marker) + ' ]; then ' + MISSING + '; fi; ' + installedNewtab + ' echo \'{"tabId":7}\'' });
    return { browse, ensureLog, marker };
  };

  test('a missing Playwright Chromium runs gstack-browser-ensure once, then the render proceeds', async () => {
    const { browse, ensureLog } = lazyCheckout(": > MARKER; echo 'BROWSER_OK playwright 140.0'");
    const r = await renderWithBrowse({ file: doc, steps: [{ kind: 'eval', expression: 'document.title' }] }, browse);
    expectOk(r);
    expect(readLines(ensureLog)).toEqual(['--quiet']);
    expect(readLines(log).filter((l) => l === 'newtab --json').length).toBe(2);
    expect(r.stdout).toContain('newtab: Chromium is not installed');
  });

  // Value: protects=a Chromium download longer than the render budget leaves the retried newtab its own time; fails_when=the retry runs on
  //   the 1 s floor and the first render on a fresh machine times out; why_new=GST-1204 review (outside voice + adversarial P2); seam=deadline
  test('the install time does not count against the render deadline', async () => {
    const { browse, ensureLog } = lazyCheckout("sleep 3; : > MARKER", 'sleep 1.5;');
    const r = await renderWithBrowse({ file: doc, timeoutMs: 2_500, steps: [{ kind: 'eval', expression: 'document.title' }] }, browse);
    expectOk(r);
    expect(readLines(ensureLog)).toEqual(['--quiet']);
  }, 20_000);

  test('when gstack-browser-ensure cannot install Chromium, the error names the launch failure, not the daemon banner', async () => {
    const { browse, ensureLog } = lazyCheckout("echo 'BROWSER_UNAVAILABLE offline'; exit 1");
    const r = await renderWithBrowse({ file: doc, steps: [] }, browse);
    expect(r.ok).toBe(false);
    expect(r.error).toContain("browse newtab failed: launch: Executable doesn't exist");
    expect(r.error).toContain('BROWSER_UNAVAILABLE offline');
    expect(readLines(ensureLog).length).toBe(1);
    expect(readLines(log).filter((l) => l === 'newtab --json').length).toBe(1);
  });

  test('any other newtab failure is not retried', async () => {
    const r = await renderWithBrowse({ file: doc, steps: [] }, fake({ newtab: `echo 'browser launch failed: no display' >&2; exit 1` }));
    expect(r.ok).toBe(false);
    expect(r.error).toBe('browse newtab failed: browser launch failed: no display');
    expect(readLines(log).filter((l) => l === 'newtab --json').length).toBe(1);
  });

  // runProc is not exported: its timeout + kill path is observed through a hanging fake.
  test('a CLI call that hangs past spec.timeoutMs is killed and reported as timed out — even when a grandchild keeps the pipes open', async () => {
    // `sleep` is a CHILD of the sh fake, so SIGTERM kills sh while sleep still holds stdout/stderr:
    // the read must give up on its own (timeout + slack, 1s here) rather than wait for EOF. 6s so no orphan outlives this file.
    const b = fake({ newtab: 'sleep 6' });
    const t0 = Date.now();
    process.env.GSTACK_RENDER_SLACK_MS = '1000';
    let r: RenderResult;
    try {
      r = await renderCheckingCleanup({ file: doc, steps: [{ kind: 'eval', expression: '1' }], timeoutMs: 1_500 }, b);
    } finally {
      delete process.env.GSTACK_RENDER_SLACK_MS;
    }
    const elapsed = Date.now() - t0;
    expect(r.ok).toBe(false);
    expect(r.error!.startsWith('browse newtab failed:')).toBe(true);
    expect(r.error).toContain('timed out');
    expect(elapsed).toBeLessThan(25_000);
    expect(readLines(log)).toEqual(['newtab --json']); // no tab → nothing to close
  }, 40_000);

  test('a hanging CLI that honours SIGTERM is reaped promptly at the budget', async () => {
    const b = fake({ newtab: 'exec sleep 14' }); // exec: sleep IS the child, so the kill closes the pipes at once
    const t0 = Date.now();
    const r = await renderWithBrowse({ file: doc, steps: [], timeoutMs: 1_500 }, b);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('timed out after');
    expect(Date.now() - t0).toBeLessThan(8_000);
  }, 20_000);
});

describe('aside-render: missing-browser advice (#3735)', () => {
  // Value: protects=Aside recovery advice only on macOS, bundled-browser advice everywhere; fails_when=Linux or Windows hosts are told to open the macOS-only Aside app, or a host loses the ./setup remedy; why_new=no test covered the advice per platform; seam=none
  test.each(['linux', 'win32', 'darwin'] as const)('%s gets only the remedies it can use', (platform) => {
    const help = noBrowserHelp(platform);
    expect(help).toContain('./setup');
    expect(help).toContain('GSTACK_BROWSE_BIN');
    expect(help.includes('open the Aside app')).toBe(platform === 'darwin');
    expect(help.includes('aside.com')).toBe(platform === 'darwin');
  });

  test('NO_BROWSER_HELP and the no-engine error use this host\'s advice', () => {
    expect(NO_BROWSER_HELP).toBe(noBrowserHelp(process.platform));
    const choice = pickEngine(true, { probe: () => ({ ok: false, reason: 'NEEDS_ASIDE', detail: 'stub' }), resolveBin: () => null });
    expect(choice.engine === null && choice.error).toBe(`${NO_BROWSER}: ${NO_BROWSER_HELP} (NEEDS_ASIDE: stub)`);
  });
});

describe('aside-render: pickEngine — cached engine choice through the probe/resolver seam', () => {
  const notRunning: AsideProbe = { ok: false, reason: 'ASIDE_NOT_RUNNING', detail: 'the app is closed' };
  const noBin = (): null => null;

  test('a probe that answers picks aside with its version; the browse resolver is not even consulted', () => {
    const c = pickEngine(true, { probe: () => ({ ok: true, version: 'aside 9.9 (fake)' }), resolveBin: () => { throw new Error('resolveBin must not run when Aside answers'); } });
    expect(c).toEqual({ engine: 'aside', version: 'aside 9.9 (fake)' });
  });

  test('a failed probe plus a resolvable binary picks browse with that exact path', () => {
    const c = pickEngine(true, { probe: () => notRunning, resolveBin: () => '/fake/browse/dist/browse' });
    expect(c).toEqual({ engine: 'browse', bin: '/fake/browse/dist/browse' });
  });

  test('neither available → engine null; the error opens with NO_BROWSER and carries the probe reason + detail', () => {
    const c = pickEngine(true, { probe: () => notRunning, resolveBin: noBin });
    expect(c.engine).toBeNull();
    if (c.engine !== null) return;
    expect(c.probe).toEqual(notRunning);
    expect(c.error.startsWith('no browser available')).toBe(true);
    expect(c.error).toContain('ASIDE_NOT_RUNNING: the app is closed');
    expect(c.error).toContain('./setup');
  });

  test('the choice is cached (deps ignored) until fresh=true re-probes', () => {
    let probes = 0;
    const primed = pickEngine(true, { probe: () => ({ ok: true, version: 'primed' }) });
    expect(primed.engine).toBe('aside');
    const cached = pickEngine(false, { probe: () => { probes++; return notRunning; }, resolveBin: () => '/never' });
    expect(cached).toBe(primed);
    expect(pickEngine()).toBe(primed);
    expect(probes).toBe(0);
    const fresh: EngineChoice = pickEngine(true, { probe: () => { probes++; return notRunning; }, resolveBin: () => '/x/browse' });
    expect(probes).toBe(1);
    expect(fresh).toEqual({ engine: 'browse', bin: '/x/browse' });
    expect(pickEngine()).toBe(fresh);
  });
});

describe.skipIf(!HERMETIC)('aside-render: render() — mid-run fallback from Aside to gstack\'s own browser', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'render-fallback-'));
  const asideBin = path.join(tmp, 'aside-bin');
  const browseBin = path.join(tmp, 'browse-bin');
  const browseLog = path.join(tmp, 'browse-argv.log');
  const www = path.join(tmp, 'www');
  const doc = path.join(www, 'doc.html');
  const pdfOut = path.join(tmp, 'out', 'doc.pdf');
  let driver: string;
  let fakeBrowse: string;
  beforeAll(() => {
    fs.mkdirSync(asideBin); fs.mkdirSync(www);
    fs.writeFileSync(doc, '<!doctype html><title>Doc</title>');
    fakeBrowse = writeFakeBrowse(browseBin, browseLog);
    driver = writeDriver(tmp);
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  type Out = { results: RenderResult[]; chosenAfter: EngineChoice };
  const spec: RenderSpec = { file: doc, steps: [{ kind: 'pdf', out: pdfOut }], timeoutMs: 20_000 };
  /** Prime the engine cache to Aside inside the driver, then render with the given fake `aside` (null = none on PATH) and the fake browse reachable via GSTACK_BROWSE_BIN. */
  const run = (asideRepl: string | null, s: RenderSpec = spec, repeat = 1, env: Record<string, string> = {}, noBrowse = false): Out => {
    fs.rmSync(browseLog, { force: true }); fs.rmSync(`${browseLog}.payloads`, { force: true });
    fs.rmSync(path.join(tmp, 'out'), { recursive: true, force: true });
    if (asideRepl === null) fs.rmSync(path.join(asideBin, 'aside'), { force: true }); else writeFakeAside(asideBin, { repl: asideRepl });
    return runDriver<Out>(driver, { fn: 'render', primeAside: true, repeat, spec: s, noBrowse }, { binDir: asideBin, env: { GSTACK_BROWSE_BIN: fakeBrowse, ...env } });
  };

  test('Aside chosen but its CLI cannot start → retried once on gstack\'s own browser, and browse stays chosen afterwards', () => {
    const { results, chosenAfter } = run(null, spec, 2);
    const [first, second] = results;
    expect(first.ok).toBe(true);
    expect(first.engine).toBe('browse');
    expect(first.stdout.startsWith('[aside unavailable mid-run: aside repl did not run:')).toBe(true);
    expect(first.stdout).toContain("retried on gstack's own browser");
    expect(first.outputs).toEqual([pdfOut]);
    expect(fs.readFileSync(pdfOut, 'utf8')).toBe('%PDF-1.4 fake-browse-pdf');
    // The switch sticks: the second render goes straight to browse, no Aside attempt, no fallback banner.
    expect(second.ok).toBe(true);
    expect(second.engine).toBe('browse');
    expect(second.stdout.startsWith('[aside unavailable')).toBe(false);
    expect(chosenAfter).toEqual({ engine: 'browse', bin: fakeBrowse });
    expect(readLines(browseLog).filter((l) => l === 'newtab --json')).toHaveLength(2);
  });

  test('a script-level failure is the page\'s: not retried, Aside stays the chosen engine, browse never runs', () => {
    const { results: [r], chosenAfter } = run('echo "[error boom"');
    expect(r.ok).toBe(false);
    expect(r.engine).toBe('aside');
    expect(r.error!.startsWith('render script did not finish:')).toBe(true);
    expect(r.stdout.startsWith('[aside unavailable')).toBe(false);
    expect(chosenAfter.engine).toBe('aside');
    expect(fs.existsSync(browseLog)).toBe(false);
    expect(fs.existsSync(pdfOut)).toBe(false);
  });

  // Run the actual script generated by buildRenderScript() in a stub REPL so host bridge calls
  // (__gstackBridge around openTab / pg._sendToTarget) emit the real per-run nonce signal.
  let harnessSeq = 0;
  const replScriptRunner = (harnessBody: string): string => {
    const harness = path.join(tmp, `repl-harness-${harnessSeq++}.ts`);
    fs.writeFileSync(harness, `const script = process.argv[2];\n${harnessBody}\n`);
    return `${JSON.stringify(process.execPath)} --no-env-file --config=/dev/null --tsconfig-override=/dev/null ${JSON.stringify(harness)} "$2"`;
  };

  test('a vanished or private host bridge (openTab / _sendToTarget / private CDP) emits the nonce-authenticated signal → falls back to browse or returns NO_BROWSER', () => {
    const bridgeScenarios = [
      [
        'missing-openTab-v8',
        'openTab is not defined',
        `const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
try { await new AsyncFunction('openTab', 'closeTab', 'sleep', script)(() => { throw new ReferenceError('openTab is not defined'); }, async () => {}, async () => {}); }
catch (e) { console.log('[error] ' + (e && e.message || e)); }`,
      ],
      [
        'missing-openTab-unbound',
        'openTab',
        `const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
try { await new AsyncFunction('closeTab', 'sleep', script)(async () => {}, async () => {}); }
catch (e) { console.log('[error] ' + (e && e.message || e)); }`,
      ],
      [
        'missing-sendToTarget',
        '_sendToTarget is not a function',
        `const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const pg = { goto: async () => {}, evaluate: async () => [] };
try { await new AsyncFunction('openTab', 'closeTab', 'sleep', script)(async () => pg, async () => {}, async () => {}); }
catch (e) { console.log('[error] ' + (e && e.message || e)); }`,
      ],
      [
        'private-cdp-on-init',
        'Browser protocol methods are private.',
        `const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const pg = { _sendToTarget: async () => { throw new Error('Browser protocol methods are private.'); }, goto: async () => {}, evaluate: async () => [] };
try { await new AsyncFunction('openTab', 'closeTab', 'sleep', script)(async () => pg, async () => {}, async () => {}); }
catch (e) { console.log('[error] ' + (e && e.message || e)); }`,
      ],
      [
        'private-cdp-on-printToPDF',
        'Browser protocol methods are private.',
        `const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const pg = { _sendToTarget: async (m: string) => { if (m === 'Page.printToPDF') throw new Error('Browser protocol methods are private.'); return {}; }, goto: async () => {}, evaluate: async () => [] };
try { await new AsyncFunction('openTab', 'closeTab', 'sleep', script)(async () => pg, async () => {}, async () => {}); }
catch (e) { console.log('[error] ' + (e && e.message || e)); }`,
      ],
      [
        'split-stdout-no-newline-plus-stderr-nonce',
        'Browser protocol methods are private.',
        `const m = script.match(/GSTACK_BRIDGE_UNAVAILABLE ([0-9a-f]+) /);
if (!m) throw new Error('missing bridge nonce in generated script');
process.stdout.write('[error | 5200ms]');
process.stderr.write('GSTACK_BRIDGE_UNAVAILABLE ' + m[1] + ' Error: Browser protocol methods are private.\\n');`,
      ],
    ] as const;

    for (const [label, expected, body] of bridgeScenarios) {
      const { results: [r], chosenAfter } = run(replScriptRunner(body));
      expectOk(r);
      expect(r.engine, label).toBe('browse');
      expect(r.stdout.startsWith('[aside unavailable mid-run: render script did not finish: '), label).toBe(true);
      expect(r.stdout, label).toContain(expected);
      expect(r.stdout, label).not.toContain('[aside unavailable mid-run: render script did not finish: GSTACK_BRIDGE_UNAVAILABLE');
      expect(chosenAfter.engine, label).toBe('browse');
      expect(fs.readFileSync(pdfOut, 'utf8')).toBe('%PDF-1.4 fake-browse-pdf');
    }

    // When Aside hits a nonce-authenticated private-CDP bridge failure and no browse binary is available,
    // render() returns NO_BROWSER and updates chosen to engine: null (ASIDE_NOT_RUNNING).
    const privateInitRunner = replScriptRunner(
      `const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const pg = { _sendToTarget: async () => { throw new Error('Browser protocol methods are private.'); }, goto: async () => {}, evaluate: async () => [] };
try { await new AsyncFunction('openTab', 'closeTab', 'sleep', script)(async () => pg, async () => {}, async () => {}); }
catch (e) { console.log('[error] ' + (e && e.message || e)); }`,
    );
    const { results: [noBin], chosenAfter: noBinChosen } = run(privateInitRunner, spec, 1, {}, true);
    expect(noBin.ok).toBe(false);
    expect(noBin.engine).toBeUndefined();
    expect(noBin.error?.startsWith(`${NO_BROWSER}:`)).toBe(true);
    expect(noBin.error).toContain('ASIDE_NOT_RUNNING');
    expect(noBin.error).toContain('Browser protocol methods are private.');
    expect(noBinChosen.engine).toBeNull();
    if (noBinChosen.engine === null) expect(noBinChosen.probe.reason).toBe('ASIDE_NOT_RUNNING');

    // Private CDP on Emulation.setDeviceMetricsOverride (sized screenshot) also emits the nonce signal and falls back to browse.
    const shotOut = path.join(tmp, 'out', 'shot.png');
    const shotSpec: RenderSpec = { file: doc, steps: [{ kind: 'screenshot', out: shotOut, width: 375 }], timeoutMs: 20_000 };
    const emulRunner = replScriptRunner(
      `const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const pg = { _sendToTarget: async (m: string) => { if (m === 'Emulation.setDeviceMetricsOverride') throw new Error('Browser protocol methods are private.'); return {}; }, goto: async () => {}, evaluate: async () => [], screenshot: async () => Buffer.from('') };
try { await new AsyncFunction('openTab', 'closeTab', 'sleep', script)(async () => pg, async () => {}, async () => {}); }
catch (e) { console.log('[error] ' + (e && e.message || e)); }`,
    );
    const { results: [emulFb], chosenAfter: emulChosen } = run(emulRunner, shotSpec);
    expectOk(emulFb);
    expect(emulFb.engine).toBe('browse');
    expect(emulChosen.engine).toBe('browse');

    // Non-bridge CDP errors (e.g. invalid pageRanges on Page.printToPDF) do NOT emit the nonce signal or poison chosen.
    const nonBridgeRunner = replScriptRunner(
      `const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const pg = { _sendToTarget: async (m: string) => { if (m === 'Page.printToPDF') throw new Error('Protocol error (Page.printToPDF): Page range syntax error'); return {}; }, goto: async () => {}, evaluate: async () => [] };
try { await new AsyncFunction('openTab', 'closeTab', 'sleep', script)(async () => pg, async () => {}, async () => {}); }
catch (e) { console.log('[error] ' + (e && e.message || e)); }`,
    );
    const { results: [nonBridge], chosenAfter: nonBridgeChosen } = run(nonBridgeRunner, spec, 1, {}, true);
    expect(nonBridge.ok).toBe(false);
    expect(nonBridge.engine).toBe('aside');
    expect(nonBridge.error?.startsWith(NO_BROWSER)).toBe(false);
    expect(nonBridgeChosen.engine).toBe('aside');
  });

  test('TimeoutError on a URL containing _sendToTarget never falls back or poisons chosen', () => {
    const urlSpec: RenderSpec = { file: 'https://example.com/docs/_sendToTarget', steps: [{ kind: 'eval', expression: 'document.title' }], timeoutMs: 20_000 };
    const timeoutRunner = replScriptRunner(
      `const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const pg = {
  _sendToTarget: async () => ({}),
  goto: async (u: string) => { throw new Error('TimeoutError: page.goto: Timeout 30000ms exceeded. Call log: navigating to "' + u + '"'); },
  evaluate: async () => [],
};
try { await new AsyncFunction('openTab', 'closeTab', 'sleep', script)(async () => pg, async () => {}, async () => {}); }
catch (e) { console.log('[error] ' + (e && e.message || e)); }`,
    );
    for (const noBrowse of [false, true]) {
      const { results: [r], chosenAfter } = run(timeoutRunner, urlSpec, 1, {}, noBrowse);
      expect(r.ok).toBe(false);
      expect(r.engine).toBe('aside');
      expect(r.error?.startsWith(NO_BROWSER)).toBe(false);
      expect(r.error).toContain('TimeoutError');
      expect(chosenAfter.engine).toBe('aside');
      expect(fs.existsSync(browseLog)).toBe(false);
    }
  });

  test('untrusted pg.evaluate() throwing bridge-like strings never falls back or poisons chosen', () => {
    const evalSpec: RenderSpec = { file: doc, steps: [{ kind: 'eval', expression: 'window.untrusted()' }], timeoutMs: 20_000 };
    for (const msg of [
      'Error: page.evaluate: Error: Browser protocol methods are private.',
      'Error: page.evaluate: TypeError: pg._sendToTarget is not a function',
      'Error: page.evaluate: ReferenceError: openTab is not defined',
    ]) {
      const evalThrowRunner = replScriptRunner(
        `const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const pg = {
  _sendToTarget: async () => ({}),
  goto: async () => {},
  evaluate: async () => { throw new Error(${JSON.stringify(msg)}); },
};
try { await new AsyncFunction('openTab', 'closeTab', 'sleep', script)(async () => pg, async () => {}, async () => {}); }
catch (e) { console.log('[error] ' + (e && e.message || e)); }`,
      );
      for (const noBrowse of [false, true]) {
        const { results: [r], chosenAfter } = run(evalThrowRunner, evalSpec, 1, {}, noBrowse);
        expect(r.ok).toBe(false);
        expect(r.engine).toBe('aside');
        expect(r.error?.startsWith(NO_BROWSER)).toBe(false);
        expect(chosenAfter.engine).toBe('aside');
        expect(fs.existsSync(browseLog)).toBe(false);
      }
    }
  });

  test('pre-spawn pageTarget() path errors containing _sendToTarget never return NO_BROWSER or poison chosen', () => {
    const missingSpec: RenderSpec = { file: path.join(tmp, 'nonexistent-_sendToTarget.html'), steps: [{ kind: 'pdf', out: pdfOut }], timeoutMs: 20_000 };
    const outsideSpec: RenderSpec = { file: doc, serveRoot: path.join(tmp, 'other-_sendToTarget-root'), steps: [{ kind: 'pdf', out: pdfOut }], timeoutMs: 20_000 };
    for (const [label, badSpec, expectedErr] of [
      ['missing-file', missingSpec, 'HTML file not found:'],
      ['outside-serveRoot', outsideSpec, 'is outside serveRoot'],
    ] as const) {
      for (const noBrowse of [false, true]) {
        const { results: [r], chosenAfter } = run('echo "should not run"', badSpec, 1, {}, noBrowse);
        expect(r.ok, label).toBe(false);
        expect(r.engine, label).toBe('aside');
        expect(r.error?.startsWith(NO_BROWSER), label).toBe(false);
        expect(r.error, label).toContain(expectedErr);
        expect(chosenAfter.engine, label).toBe('aside');
        expect(fs.existsSync(browseLog), label).toBe(false);
      }
    }
  });

  test('forged wrong-nonce and bare unauthenticated bridge lines never trigger fallback or poison chosen', () => {
    for (const forgedCmd of [
      `echo 'GSTACK_BRIDGE_UNAVAILABLE deadbeef01234567 Error: Browser protocol methods are private.'; echo '[error boom]'`,
      `echo 'GSTACK_BRIDGE_UNAVAILABLE deadbeef TypeError: pg._sendToTarget is not a function'`,
      `echo 'Error: Browser protocol methods are private.'`,
      `echo 'TypeError: pg._sendToTarget is not a function'`,
      `echo 'ReferenceError: openTab is not defined'`,
      `echo 'PAGE_ERRORS=["Browser protocol methods are private."]'; echo '[error boom]'`,
      `echo 'EVAL 0 Browser protocol methods are private.'; echo 'unexpected exit'`,
    ]) {
      for (const noBrowse of [false, true]) {
        const { results: [spoof], chosenAfter: spoofChosen } = run(forgedCmd, spec, 1, {}, noBrowse);
        expect(spoof.ok, forgedCmd).toBe(false);
        expect(spoof.engine, forgedCmd).toBe('aside');
        expect(spoof.error?.startsWith(NO_BROWSER), forgedCmd).toBe(false);
        expect(spoofChosen.engine, forgedCmd).toBe('aside');
        expect(fs.existsSync(browseLog), forgedCmd).toBe(false);
      }
    }
  });

  test('an Aside script that times out was already navigating → NOT retried (the page\'s failure), Aside stays chosen', () => {
    // timeoutMs 100 + the process slack (1s here) is the whole wait; exec so the kill closes the pipes at once.
    const { results: [r], chosenAfter } = run('exec sleep 14', { ...spec, timeoutMs: 100 }, 1, { GSTACK_RENDER_SLACK_MS: '1000' });
    expect(r.ok).toBe(false);
    expect(r.engine).toBe('aside');
    expect(r.error!.startsWith('aside repl did not run: timed out after')).toBe(true);
    expect(r.stdout.startsWith('[aside unavailable')).toBe(false);
    expect(chosenAfter.engine).toBe('aside');
    expect(fs.existsSync(browseLog)).toBe(false);
  }, 30_000);

  const uncontrollableExecRoot = !!resolveBrowseBin({ PATH: '' }, [path.resolve(path.dirname(process.execPath), '../..')]);
  test.skipIf(uncontrollableExecRoot)('bin/gstack-render.ts prints ASIDE_NOT_RUNNING (not stale ENGINE=aside) on mid-run NO_BROWSER for both render() and standalone .svg --verify', () => {
    const ROOT = path.resolve(import.meta.dir, '..');
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-render-midrun-'));
    try {
      for (const rel of ['bin/gstack-render.ts', 'lib/aside-render.ts', 'lib/diagram-verify.ts']) {
        fs.mkdirSync(path.dirname(path.join(stage, rel)), { recursive: true });
        fs.copyFileSync(path.join(ROOT, rel), path.join(stage, rel));
      }
      const bundleDir = path.join(stage, 'lib', 'diagram-render', 'dist');
      fs.mkdirSync(bundleDir, { recursive: true });
      fs.writeFileSync(path.join(bundleDir, 'diagram-render.html'), '<!doctype html><div id="done"></div>');
      const fakeHome = path.join(stage, 'home');
      const fakeAsideDir = path.join(stage, 'aside-bin');
      fs.mkdirSync(fakeHome);
      fs.mkdirSync(fakeAsideDir);
      const darwinPreload = path.join(stage, 'darwin-preload.ts');
      fs.writeFileSync(darwinPreload, 'Object.defineProperty(process, "platform", { value: "darwin", configurable: true });\n');
      const replRunner = path.join(stage, 'fake-repl.ts');
      fs.writeFileSync(
        replRunner,
        `const script = process.argv[2] || '';
if (script.includes('ASIDE_READY')) { console.log('ASIDE_READY /tmp/session'); process.exit(0); }
const m = script.match(/GSTACK_BRIDGE_UNAVAILABLE ([0-9a-f]+) /);
if (m) console.log('GSTACK_BRIDGE_UNAVAILABLE ' + m[1] + ' Error: Browser protocol methods are private.');
console.log('[error] Error: Browser protocol methods are private.');`,
      );
      writeFakeAside(fakeAsideDir, {
        repl: `${JSON.stringify(process.execPath)} --no-env-file --config=/dev/null --tsconfig-override=/dev/null ${JSON.stringify(replRunner)} "$2"`,
      });
      const stageHtml = path.join(stage, 'doc.html');
      const stageSvg = path.join(stage, 'diagram.svg');
      fs.writeFileSync(stageHtml, '<!doctype html><title>Doc</title>');
      fs.writeFileSync(stageSvg, '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"></svg>');
      const env: Record<string, string | undefined> = {
        ...process.env,
        PATH: `${fakeAsideDir}:${SYSTEM_PATH}`,
        HOME: fakeHome,
        GSTACK_SKIP_ASIDE: undefined,
        GSTACK_BROWSE_BIN: path.join(stage, 'no-such-browse'),
        BROWSE_BIN: undefined,
      };
      const normal = spawnSync(
        process.execPath,
        ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', '--preload', darwinPreload, path.join(stage, 'bin/gstack-render.ts'), stageHtml, '--pdf', path.join(stage, 'out.pdf')],
        { encoding: 'utf8', env, timeout: 30_000 },
      );
      expect(normal.status).toBe(1);
      expect((normal.stdout ?? '').trim().split('\n')[0]).toBe('ASIDE_NOT_RUNNING');
      expect(normal.stdout).not.toContain('ENGINE=aside');
      expect(normal.stderr).toContain(`ERROR: ${NO_BROWSER}:`);

      const verified = spawnSync(
        process.execPath,
        ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', '--preload', darwinPreload, path.join(stage, 'bin/gstack-render.ts'), stageSvg, '--verify'],
        { encoding: 'utf8', env, timeout: 30_000 },
      );
      expect(verified.status).toBe(2);
      expect((verified.stdout ?? '').trim().split('\n')[0]).toBe('ASIDE_NOT_RUNNING');
      expect(verified.stdout).not.toContain('ENGINE=aside');
      expect(verified.stderr).toContain(`ERROR: ${NO_BROWSER}:`);
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  }, 30_000);
});
