/**
 * Runtime DOM probe validation suite for the consolidated live-page probes:
 *   1. Zero fn.toString() serialization/compilation crashes across PROBE_FNS and APP_FNS.
 *   2. Folded ellipsis/disclosure check inside text-clipped (--scope app --full-house):
 *      accessible disclosure controls are NOT false positives; unassisted truncation,
 *      hover-only title, and non-accessible span clicks ARE caught.
 *   3. Inheritance-guarded render-clickable-non-control (--render):
 *      inherited cursor: pointer inside native controls or parent containers is NOT
 *      a false positive; direct cursor: pointer or onclick on non-controls lacking
 *      role/tabindex IS caught (once on the outer node, never double-flagged on children).
 *   4. Scoped duplicate-accessible-name (--render):
 *      same-container duplicate button/link names with distinct outcomes ARE caught;
 *      different containers, identical outcomes, and aria-label disambiguation stay clean.
 *   5. Live browser --before / --kept (glKeptSnapshot + glKeptHydration):
 *      clean redesign exits 0, dropped control exits 2, unhydrated SPA shell exits 3.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pickEngine, render, renderWithBrowse, resolveBrowseBin, type EngineChoice, type RenderSpec } from '../lib/aside-render';
import { runKeptCheck } from '../lib/design-lint/redesign-kept';
import { lintApp } from '../lib/design-lint/render-app';
import { lintRender } from '../lib/design-lint/render';
import { installScript, probeScript } from '../lib/design-lint/render-probe';
import { appInstallScript, appProbeScript } from '../lib/design-lint/render-probe-app';
import { asideAvailable } from './helpers/aside-available';
import { browserAvailable, NO_BROWSER_REASON } from './helpers/browser-available';

const ROOT = path.resolve(import.meta.dir, '..');
const CLEAN = fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'design-lint', 'clean', 'index.html'), 'utf8');
const hasBrowser = browserAvailable();
if (!hasBrowser && process.env.CI && process.platform !== 'win32') {
  throw new Error('design-lint-dom-probes: CI needs a browser: ' + NO_BROWSER_REASON);
}
if (!hasBrowser) process.stderr.write(`design-lint-dom-probes: SKIPPED browser tests — ${NO_BROWSER_REASON}\n`);

const engine = (): EngineChoice => {
  if (asideAvailable()) return pickEngine(true);
  const bin = resolveBrowseBin();
  return bin
    ? { engine: 'browse', bin }
    : { engine: null, probe: { ok: false, reason: 'NEEDS_ASIDE', detail: NO_BROWSER_REASON }, error: NO_BROWSER_REASON };
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'design-lint-dom-probes-'));
let base = '';
let server: ReturnType<typeof Bun.serve> | null = null;

beforeAll(() => {
  if (!hasBrowser) return;
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const rel = decodeURIComponent(new URL(req.url).pathname).slice(1);
      const file = path.join(tmpDir, rel);
      if (!file.startsWith(tmpDir + path.sep) || !fs.existsSync(file)) return new Response('not found', { status: 404 });
      return new Response(Bun.file(file));
    },
  });
  base = 'http://127.0.0.1:' + server.port;
});

afterAll(() => {
  server?.stop(true);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const writeFixture = (name: string, html: string): string => {
  const file = path.join(tmpDir, name);
  fs.writeFileSync(file, html);
  return file;
};

const cleanWith = (css: string, body: string): string =>
  CLEAN.replace('</style>', css + '\n</style>').replace('</main>', body + '\n</main>');

const appPage = (name: string, css: string, body: string): string => {
  writeFixture(
    name,
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>' + name + '</title>'
      + '<style>* { box-sizing: border-box } body { margin: 0; font: 16px/22px sans-serif; background: #141414; color: #f2f2f2 } ' + css + '</style></head>'
      + '<body>' + body + '</body></html>',
  );
  return `${base}/${name}`;
};

describe('design-lint DOM probes: fn.toString() serialization and compilation safety', () => {
  test('installScript and appInstallScript carry all probes, no module references, and compile cleanly with 0 crashes', () => {
    const pageJs = installScript();
    for (const k of ['setup', 'quality', 'clickable', 'dupNames', 'kept', 'keptHydration']) {
      expect(pageJs).toContain(k + ': (');
    }
    expect(pageJs).not.toMatch(/\bimport\b|\bexport\b|require\(/);
    // Compile the exact serialized scripts with Function constructor to verify 0 syntax errors
    expect(() => new Function('window', 'return ' + pageJs)).not.toThrow();
    expect(() => new Function('window', 'return ' + probeScript('P.quality(P)'))).not.toThrow();
    expect(() => new Function('window', 'return ' + probeScript('P.kept(P)'))).not.toThrow();

    const appJs = appInstallScript();
    expect(appJs).toContain('clipped: (');
    expect(appJs).not.toMatch(/\bimport\b|\bexport\b|require\(/);
    expect(() => new Function('window', 'return ' + appJs)).not.toThrow();
    expect(() => new Function('window', 'return ' + appProbeScript('P.clipped(P, document.body)'))).not.toThrow();
  });

  test('glHide/glRestore preserves raw inline styles, !important priorities, var() shorthands with sibling longhands, concurrent hides in both orders, Blink flush, and strict CSP fallback', () => {
    type Decl = { value: string; priority: string };
    const makeEl = (initialStyle: string | null, opts: { cspBlocked?: boolean } = {}) => {
      let rawAttr: string | null = initialStyle;
      let styleDirty = false;
      let flushedBeforeRemove = false;
      const map = new Map<string, Decl>();
      const parseAttr = (raw: string | null) => {
        map.clear();
        if (!raw) return;
        for (const part of raw.split(';')) {
          const idx = part.indexOf(':');
          if (idx < 0) continue;
          const prop = part.slice(0, idx).trim();
          let val = part.slice(idx + 1).trim();
          let priority = '';
          if (/!important\s*$/i.test(val)) {
            priority = 'important';
            val = val.replace(/!important\s*$/i, '').trim();
          }
          if (prop) map.set(prop, { value: val, priority });
        }
      };
      const serializeCss = () => [...map.entries()].map(([k, d]) => `${k}: ${d.value}${d.priority ? ' !' + d.priority : ''};`).join(' ');
      parseAttr(rawAttr);
      const styleObj = {
        get cssText() { return serializeCss(); },
        getPropertyValue: (prop: string) => map.get(prop)?.value ?? '',
        getPropertyPriority: (prop: string) => map.get(prop)?.priority ?? '',
        setProperty: (prop: string, value: string, priority = '') => {
          map.set(prop, { value, priority });
          rawAttr = serializeCss();
          styleDirty = true;
        },
        removeProperty: (prop: string) => {
          const prev = map.get(prop)?.value ?? '';
          map.delete(prop);
          rawAttr = serializeCss();
          styleDirty = true;
          return prev;
        },
      };
      return {
        wasFlushedBeforeRemove: () => flushedBeforeRemove,
        getAttribute: (name: string) => {
          if (name !== 'style') return null;
          styleDirty = false;
          return rawAttr;
        },
        hasAttribute: (name: string) => (name === 'style' ? rawAttr !== null : false),
        setAttribute: (name: string, value: string) => {
          if (name !== 'style') return;
          if (opts.cspBlocked) return; // Simulate strict CSP blocking setAttribute('style', ...)
          rawAttr = value;
          styleDirty = false;
          parseAttr(rawAttr);
        },
        removeAttribute: (name: string) => {
          if (name !== 'style') return;
          flushedBeforeRemove = !styleDirty;
          if (styleDirty) {
            // Simulate Blink leaving phantom style="" when dirty inline style was not flushed first.
            rawAttr = '';
            map.clear();
            return;
          }
          rawAttr = null;
          map.clear();
        },
        style: styleObj,
        getBoundingClientRect: () => ({ left: 10, top: 20, right: 110, bottom: 50, width: 100, height: 30 }),
      };
    };

    const textStyle = 'color: #777 !important; text-shadow: 0 1px 2px rgba(0, 0, 0, 0.4); -webkit-text-stroke: 2px rgb(255, 0, 0) !important; text-decoration-color: #336699 !important; outline-style: solid; box-shadow: 0 0 0 2px #0055ff !important;';
    const textEl = makeEl(textStyle);
    const strokeColorOnlyEl = makeEl('-webkit-text-stroke-color: crimson;');
    const plainEl = makeEl(null);
    const emptyStyleEl = makeEl('');
    const varSiblingStyle = '-webkit-text-stroke: var(--s); -webkit-text-stroke-color: orange; text-decoration: var(--d); text-decoration-thickness: 4px; outline: var(--r); outline-color: blue;';
    const varSiblingEl = makeEl(varSiblingStyle);
    const bothStyle = 'color: #222 !important; outline-style: dashed !important; box-shadow: 0 2px 4px black;';
    const bothEl = makeEl(bothStyle);
    const revBothEl = makeEl(bothStyle);
    const cspStyledEl = makeEl('color: rgb(120, 120, 120) !important; padding: 8px;', { cspBlocked: true });
    const cspEmptyEl = makeEl('', { cspBlocked: true });
    const cspVarRingEl = makeEl('outline: var(--r) !important;', { cspBlocked: true });
    const cspUntouchedRingEl = makeEl('outline: var(--r); outline-color: blue;', { cspBlocked: true });
    const stylelessEl = { getBoundingClientRect: () => ({ left: 0, top: 0, right: 50, bottom: 20, width: 50, height: 20 }) };

    const nodes: Record<string, unknown> = {
      '#text': textEl,
      '#stroke-color': strokeColorOnlyEl,
      '#plain': plainEl,
      '#empty': emptyStyleEl,
      '#var-sibling': varSiblingEl,
      '#both': bothEl,
      '#rev-both': revBothEl,
      '#csp-styled': cspStyledEl,
      '#csp-empty': cspEmptyEl,
      '#csp-var-ring': cspVarRingEl,
      '#csp-untouched-ring': cspUntouchedRingEl,
      '#nostyle': stylelessEl,
    };
    const fakeWin = { scrollTo: () => {}, __gstackLint: undefined as unknown };
    const fakeDoc = {
      createElement: () => ({ width: 0, height: 0, getContext: () => ({ clearRect() {}, fillRect() {}, getImageData: () => ({ data: [0, 0, 0, 0] }), fillStyle: '' }) }),
      querySelector: (sel: string) => nodes[sel] ?? null,
    };
    const P = new Function('window', 'document', 'innerWidth', 'scrollY', 'return ' + installScript())(fakeWin, fakeDoc, 1280, 0);

    // Restoring before hide must not touch styles; missing/styleless elements yield null rects.
    expect(P.restore(P, [{ path: '#text', kind: 'text' }, { path: '#missing', kind: 'text' }, { path: '#nostyle', kind: 'text' }])).toBe(1);
    expect(textEl.getAttribute('style')).toBe(textStyle);
    expect(P.hide(P, [{ path: '#missing', kind: 'text' }, { path: '#nostyle', kind: 'text' }])).toEqual([null, null]);

    // Duplicate hide entries + Blink flush on unstyled element + strict CSP fallback.
    const textItems = [
      { path: '#text', kind: 'text' },
      { path: '#text', kind: 'text' },
      { path: '#stroke-color', kind: 'text' },
      { path: '#plain', kind: 'text' },
      { path: '#empty', kind: 'text' },
      { path: '#var-sibling', kind: 'text' },
      { path: '#csp-styled', kind: 'text' },
      { path: '#csp-empty', kind: 'text' },
    ];
    P.hide(P, textItems);
    expect(textEl.style.getPropertyValue('color')).toBe('transparent');
    expect(textEl.style.getPropertyPriority('color')).toBe('important');
    expect(cspStyledEl.style.getPropertyValue('color')).toBe('transparent');

    P.restore(P, textItems);
    P.restore(P, textItems);
    expect(textEl.getAttribute('style')).toBe(textStyle);
    expect(strokeColorOnlyEl.getAttribute('style')).toBe('-webkit-text-stroke-color: crimson;');
    expect(plainEl.wasFlushedBeforeRemove()).toBe(true);
    expect(plainEl.hasAttribute('style')).toBe(false);
    expect(plainEl.getAttribute('style')).toBeNull();
    expect(emptyStyleEl.hasAttribute('style')).toBe(true);
    expect(emptyStyleEl.getAttribute('style')).toBe('');
    expect(varSiblingEl.getAttribute('style')).toBe(varSiblingStyle);
    // Strict CSP elements restored cleanly via CSSOM fallback without touching unrelated padding.
    expect(cspStyledEl.style.getPropertyValue('color')).toBe('rgb(120, 120, 120)');
    expect(cspStyledEl.style.getPropertyPriority('color')).toBe('important');
    expect(cspStyledEl.style.getPropertyValue('padding')).toBe('8px');
    expect(cspStyledEl.style.getPropertyValue('text-shadow')).toBe('');
    expect(cspEmptyEl.style.getPropertyValue('color')).toBe('');
    expect(cspEmptyEl.style.cssText).toBe('');

    // Concurrent text + ring hides (text restored first -> ring stays hidden).
    P.hide(P, [{ path: '#both', kind: 'text' }, { path: '#var-sibling', kind: 'ring', pad: 4 }]);
    P.hide(P, [{ path: '#both', kind: 'ring', pad: 4 }]);
    P.restore(P, [{ path: '#both', kind: 'text' }]);
    expect(bothEl.style.getPropertyValue('color')).toBe('#222');
    expect(bothEl.style.getPropertyPriority('color')).toBe('important');
    expect(bothEl.style.getPropertyValue('outline-style')).toBe('none');
    expect(bothEl.style.getPropertyPriority('outline-style')).toBe('important');
    P.restore(P, [{ path: '#both', kind: 'ring', pad: 4 }, { path: '#var-sibling', kind: 'ring', pad: 4 }]);
    expect(bothEl.getAttribute('style')).toBe(bothStyle);
    expect(varSiblingEl.getAttribute('style')).toBe(varSiblingStyle);

    // Reverse concurrent order (ring restored first -> text stays hidden, exercising if (entry.text)).
    P.hide(P, [{ path: '#rev-both', kind: 'text' }]);
    P.hide(P, [{ path: '#rev-both', kind: 'ring', pad: 4 }]);
    P.restore(P, [{ path: '#rev-both', kind: 'ring', pad: 4 }]);
    expect(revBothEl.style.getPropertyValue('outline-style')).toBe('dashed');
    expect(revBothEl.style.getPropertyPriority('outline-style')).toBe('important');
    expect(revBothEl.style.getPropertyValue('box-shadow')).toBe('0 2px 4px black');
    expect(revBothEl.style.getPropertyValue('color')).toBe('transparent');
    expect(revBothEl.style.getPropertyPriority('color')).toBe('important');
    P.restore(P, [{ path: '#rev-both', kind: 'text' }]);
    expect(revBothEl.getAttribute('style')).toBe(bothStyle);

    // Strict CSP: var() shorthand fallback restores shorthand (target !== k), and text-only restore never touches ring properties.
    P.hide(P, [{ path: '#csp-var-ring', kind: 'ring', pad: 4 }]);
    expect(cspVarRingEl.style.getPropertyValue('outline-style')).toBe('none');
    P.restore(P, [{ path: '#csp-var-ring', kind: 'ring', pad: 4 }]);
    expect(cspVarRingEl.style.getPropertyValue('outline')).toBe('var(--r)');
    expect(cspVarRingEl.style.getPropertyPriority('outline')).toBe('important');
    expect(cspVarRingEl.style.getPropertyValue('outline-style')).toBe('');

    P.hide(P, [{ path: '#csp-untouched-ring', kind: 'text' }]);
    P.restore(P, [{ path: '#csp-untouched-ring', kind: 'text' }]);
    expect(cspUntouchedRingEl.style.getPropertyValue('outline')).toBe('var(--r)');
    expect(cspUntouchedRingEl.style.getPropertyValue('outline-color')).toBe('blue');
    expect(cspUntouchedRingEl.style.getPropertyValue('color')).toBe('');
  });
});

describe.skipIf(!hasBrowser)('design-lint DOM probes: live browser measurements', () => {
  test('render-clickable-non-control: inheritance guard avoids cursor:pointer FPs while catching real non-controls once', async () => {
    const fpTrapsHtml = cleanWith(
      '.native-btn { cursor: pointer; padding: 10px 16px; } .native-link { cursor: pointer; display: inline-block; } .chk-lbl { cursor: pointer; display: inline-flex; gap: 6px; } .ok-custom { cursor: pointer; display: inline-block; padding: 8px; } .card-wrap { cursor: pointer; padding: 12px; }',
      `<section class="traps">
        <button type="button" class="native-btn"><span class="child">Save</span></button>
        <a href="/pricing" class="native-link"><div class="inner"><span>Pricing</span></div></a>
        <label class="chk-lbl"><input type="checkbox"><span>Remember me</span></label>
        <div role="button" tabindex="0" class="ok-custom"><span>Accessible toggle</span></div>
        <div class="card-wrap"><p>Card copy</p><button type="button">Open item</button></div>
      </section>`,
    );
    const fpFile = writeFixture('clickable-fp.html', fpTrapsHtml);
    const fpRes = await lintRender([fpFile], { cwd: tmpDir, engine });
    expect(fpRes.status).toBe('ran');
    expect(fpRes.findings.filter((f) => f.rule === 'render-clickable-non-control' || f.rule === 'render')).toEqual([]);

    const badHtml = cleanWith(
      '.fake-btn { cursor: pointer; display: inline-block; padding: 10px 16px; } .fake-act { cursor: pointer; display: inline-block; } .half-a { cursor: pointer; display: inline-block; } .half-b { cursor: pointer; display: inline-block; } .no-href-a { cursor: pointer; display: inline-block; }',
      `<section class="defects">
        <div class="fake-btn"><span class="nested-label">Continue checkout</span></div>
        <span class="fake-act" onclick="void(0)">Archive item</span>
        <div role="button" class="half-a">Missing tabindex</div>
        <div tabindex="0" class="half-b">Missing role</div>
        <a class="no-href-a" onclick="void(0)">Link missing href</a>
      </section>`,
    );
    const badFile = writeFixture('clickable-bad.html', badHtml);
    const badRes = await lintRender([badFile], { cwd: tmpDir, engine });
    expect(badRes.findings.filter((f) => f.rule === 'render')).toEqual([]);
    const hits = badRes.findings.filter((f) => f.rule === 'render-clickable-non-control');
    expect(hits).toHaveLength(5);
    // Outer div.fake-btn is flagged once; nested span.nested-label inherited cursor:pointer and is NOT double-flagged
    expect(hits.some((f) => f.evidence.includes('div.fake-btn') && f.evidence.includes('interactive role, tabindex'))).toBe(true);
    expect(hits.some((f) => f.evidence.includes('span.nested-label'))).toBe(false);
    expect(hits.some((f) => f.evidence.includes('span.fake-act'))).toBe(true);
    expect(hits.some((f) => f.evidence.includes('div.half-a') && f.evidence.includes('without tabindex'))).toBe(true);
    expect(hits.some((f) => f.evidence.includes('div.half-b') && f.evidence.includes('without interactive role'))).toBe(true);
    expect(hits.some((f) => f.evidence.includes('a.no-href-a'))).toBe(true);
  }, 90_000);

  test('duplicate-accessible-name: flags same-container distinct outcomes and stays clean on separate containers, same outcomes, or aria-label disambiguation', async () => {
    const cleanHtml = cleanWith(
      '.row-list { list-style: none; padding: 0; }',
      `<section class="same-outcome">
        <a id="book-top" data-testid="book-cta-1" href="/book">Book demo</a>
        <a id="book-bottom" data-testid="book-cta-2" href="/book">Book demo</a>
      </section>
      <form action="/profile" method="post"><button type="submit">Save</button><p>Long form body.</p><button type="submit">Save</button></form>
      <form action="/billing" method="post"><button type="submit">Save</button></form>
      <ul class="row-list">
        <li>Alice <button type="button" data-id="1" aria-label="Delete Alice">Delete</button></li>
        <li>Bob <button type="button" data-id="2" aria-label="Delete Bob">Delete</button></li>
      </ul>`,
    );
    const cleanFile = writeFixture('dup-clean.html', cleanHtml);
    const cleanRes = await lintRender([cleanFile], { cwd: tmpDir, engine });
    expect(cleanRes.findings.filter((f) => f.rule === 'duplicate-accessible-name' || f.rule === 'render')).toEqual([]);

    const badHtml = cleanWith(
      '.bar { display: flex; gap: 12px; }',
      `<div role="toolbar" class="bar">
        <button type="button" data-action="csv">Download report</button>
        <button type="button" data-action="pdf">Download report</button>
      </div>
      <form action="/post" method="post">
        <button type="submit" name="mode" value="draft">Publish</button>
        <button type="submit" name="mode" value="live">Publish</button>
      </form>
      <section class="links">
        <a href="/docs/v1">Read guide</a>
        <a href="/docs/v2">Read guide</a>
      </section>
      <table><tbody>
        <tr><td>Order 101</td><td><button type="button">Cancel</button></td></tr>
        <tr><td>Order 102</td><td><button type="button">Cancel</button></td></tr>
      </tbody></table>`,
    );
    const badFile = writeFixture('dup-bad.html', badHtml);
    const badRes = await lintRender([badFile], { cwd: tmpDir, engine });
    expect(badRes.findings.filter((f) => f.rule === 'render')).toEqual([]);
    const hits = badRes.findings.filter((f) => f.rule === 'duplicate-accessible-name');
    expect(hits).toHaveLength(4);
    expect(hits.some((f) => f.evidence.includes('"download report"'))).toBe(true);
    expect(hits.some((f) => f.evidence.includes('"publish"'))).toBe(true);
    expect(hits.some((f) => f.evidence.includes('"read guide"'))).toBe(true);
    expect(hits.some((f) => f.evidence.includes('"cancel"'))).toBe(true);
  }, 90_000);

  test('text-clipped folds ellipsis/disclosure check: accessible disclosures pass while unassisted, title-only, and span-only truncations fail', async () => {
    const css = 'main { padding: 24px; width: 420px } .row { display: flex; align-items: center; gap: 8px; margin-bottom: 12px } .trunc { display: block; width: 140px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis }';
    const goodUrl = appPage(
      'clip-disclosure-ok.html',
      css,
      `<main class="ready">
        <div class="row"><span class="trunc" id="d1">Very long invoice description for October reconciliation</span><button type="button" aria-expanded="false" aria-controls="d1">Show more</button></div>
        <div class="row"><p class="trunc">Another long line item with a sibling expand control</p><button type="button" aria-expanded="false">Expand</button></div>
        <button type="button" aria-expanded="false" class="trunc">Accordion summary header that expands on click</button>
        <details><summary class="trunc">Native details summary that expands full paragraph</summary><p>Full expanded details content.</p></details>
      </main>`,
    );
    const goodRes = await lintApp({
      states: [{ name: 'good', url: goodUrl }],
      within: 'main',
      waitFor: '.ready',
      fullHouse: true,
      viewports: [{ width: 900, height: 600 }],
      engine,
    });
    expect(goodRes.app.verdict).toBe('clean');
    expect(goodRes.findings.filter((f) => f.rule === 'text-clipped')).toEqual([]);

    const badUrl = appPage(
      'clip-disclosure-bad.html',
      css,
      `<main class="ready">
        <div class="row"><span class="trunc plain-cut">Unassisted truncated label with no way to read the rest</span></div>
        <div class="row"><span class="trunc title-only" title="Full text on hover only">Hover-only title attribute is not keyboard accessible</span></div>
        <div class="row"><span class="trunc span-click">Truncated next to a non-accessible span trigger</span><span onclick="void(0)">Show more</span></div>
        <div class="row"><span class="trunc kebab-row">Truncated title beside an unrelated kebab menu button</span><button type="button" aria-haspopup="menu" aria-expanded="false" aria-label="More actions">...</button></div>
        <details open><summary>Notes</summary><div class="trunc details-body">Clipped body text inside an expanded details panel must still report</div></details>
      </main>`,
    );
    const badRes = await lintApp({
      states: [{ name: 'bad', url: badUrl }],
      within: 'main',
      waitFor: '.ready',
      fullHouse: true,
      viewports: [{ width: 900, height: 600 }],
      engine,
    });
    const clipped = badRes.findings.filter((f) => f.rule === 'text-clipped');
    expect(clipped).toHaveLength(5);
    const locs = clipped.map((f) => f.app?.locator ?? '');
    expect(locs.some((l) => l.includes('plain-cut'))).toBe(true);
    expect(locs.some((l) => l.includes('title-only'))).toBe(true);
    expect(locs.some((l) => l.includes('span-click'))).toBe(true);
    expect(locs.some((l) => l.includes('kebab-row'))).toBe(true);
    expect(locs.some((l) => l.includes('details-body'))).toBe(true);
  }, 90_000);

  test('live browser --before/--kept measures rendered pages cleanly and returns exit 3 on unhydrated SPA shells', async () => {
    const beforeUrl = appPage(
      'kept-before.html',
      'nav { display: flex; gap: 12px }',
      '<header><nav><a href="/pricing">Pricing</a><a href="/docs">Docs</a></nav></header><main><form action="/checkout" method="post"><input name="email" type="email"><button type="submit">Pay now</button></form></main>',
    );
    const goodAfterUrl = appPage(
      'kept-after-ok.html',
      'nav { display: flex; gap: 12px }',
      '<header><nav><a href="/pricing/">Plans</a><a href="/docs">Documentation</a></nav></header><main><form action="/checkout" method="post"><input name="email" type="email"><button type="submit">Complete purchase</button></form></main>',
    );
    const badAfterUrl = appPage(
      'kept-after-drop.html',
      'nav { display: flex; gap: 12px }',
      '<header><nav><a href="#">Pricing</a><a href="/docs">Documentation</a></nav></header><main><form action="/checkout" method="post"><input name="email" type="email"><button type="button">Pay now</button></form></main>',
    );
    const blankAfterUrl = appPage(
      'kept-after-blank.html',
      '',
      '<div id="root"></div>',
    );

    const pass = await runKeptCheck({ before: beforeUrl, afterPaths: [], afterUrls: [goodAfterUrl], render: true, engine });
    expect([pass.status, pass.exitCode, pass.renderStatus]).toEqual(['pass', 0, 'ran']);

    const fail = await runKeptCheck({ before: beforeUrl, afterPaths: [], afterUrls: [badAfterUrl], render: true, engine });
    expect([fail.status, fail.exitCode]).toEqual(['fail', 2]);
    expect(fail.findings.length).toBeGreaterThanOrEqual(2);

    const inc = await runKeptCheck({ before: beforeUrl, afterPaths: [], afterUrls: [blankAfterUrl], render: true, engine });
    expect([inc.status, inc.exitCode]).toEqual(['inconclusive', 3]);

    // Delayed-hydration SPA passes with --wait-for once controls render, and live formmethod="get" / fieldset[disabled] are caught
    const delayedUrl = appPage(
      'kept-after-delayed.html',
      'nav { display: flex; gap: 12px }',
      `<div id="root"></div><script>setTimeout(() => { document.getElementById("root").innerHTML = '<div class="spa-ready"><header><nav><a href="/pricing">Plans</a><a href="/docs">Docs</a></nav></header><main><form action="/checkout" method="post"><input name="email" type="email"><button type="submit">Pay</button></form></main></div>'; }, 150);</script>`,
    );
    const delayedPass = await runKeptCheck({ before: beforeUrl, afterPaths: [], afterUrls: [delayedUrl], waitFor: 'form[action="/checkout"]', render: true, engine });
    expect([delayedPass.status, delayedPass.exitCode]).toEqual(['pass', 0]);

    const fmGetUrl = appPage(
      'kept-after-fmget.html',
      'nav { display: flex; gap: 12px }',
      '<header><nav><a href="/pricing">Plans</a><a href="/docs">Docs</a></nav></header><main><form action="/checkout" method="post"><fieldset disabled><input name="email" type="email"></fieldset><button type="submit" formmethod="get">Pay now</button></form></main>',
    );
    const fmGetFail = await runKeptCheck({ before: beforeUrl, afterPaths: [], afterUrls: [fmGetUrl], render: true, engine });
    expect([fmGetFail.status, fmGetFail.exitCode]).toEqual(['fail', 2]);

    // Boundary-disabled decrement stepper with enabled increment sibling + dynamic JS passes live --render,
    // while both-disabled and permanently-disabled controls still fail live --render.
    const stepperBeforeUrl = appPage(
      'kept-stepper-before.html',
      '.qty { display: flex; gap: 8px }',
      '<main><div class="qty"><button type="button" id="qty-dec" aria-label="Decrease Quantity" onclick="step(-1)">-</button><span id="qty">1</span><button type="button" id="qty-inc" aria-label="Increase Quantity" onclick="step(1)">+</button></div><button type="button" id="export-btn" onclick="go()">Export</button></main>',
    );
    const stepperBoundaryUrl = appPage(
      'kept-stepper-boundary.html',
      '.qty { display: flex; gap: 8px }',
      `<main><div class="qty"><button type="button" id="qty-dec" aria-label="Decrease Quantity" disabled>-</button><span id="qty">1</span><button type="button" id="qty-inc" aria-label="Increase Quantity">+</button></div><button type="button" id="export-btn">Export</button></main><script>let q = 1; const dec = document.getElementById("qty-dec"); const inc = document.getElementById("qty-inc"); function sync() { dec.disabled = q <= 1; } inc.addEventListener("click", () => { q++; sync(); }); dec.addEventListener("click", () => { q--; sync(); }); document.getElementById("export-btn").addEventListener("click", () => {}); sync();</script>`,
    );
    const stepperPermDisabledUrl = appPage(
      'kept-stepper-perm.html',
      '.qty { display: flex; gap: 8px }',
      '<main><div class="qty"><button type="button" id="qty-dec" aria-label="Decrease Quantity" disabled>-</button><span id="qty">1</span><button type="button" id="qty-inc" aria-label="Increase Quantity">+</button></div><button type="button" id="export-btn" disabled>Export</button></main>',
    );
    const stepperPass = await runKeptCheck({ before: stepperBeforeUrl, afterPaths: [], afterUrls: [stepperBoundaryUrl], render: true, engine });
    expect([stepperPass.status, stepperPass.exitCode, stepperPass.broken]).toEqual(['pass', 0, 0]);
    const stepperFail = await runKeptCheck({ before: stepperBeforeUrl, afterPaths: [], afterUrls: [stepperPermDisabledUrl], render: true, engine });
    expect([stepperFail.status, stepperFail.exitCode]).toEqual(['fail', 2]);
    expect(stepperFail.broken).toBeGreaterThanOrEqual(2);

    // Unrelated script toggling export-btn must NOT exempt a disabled stepper button in live DOM mode
    const stepperUnrelatedUrl = appPage(
      'kept-stepper-unrelated.html',
      '.qty { display: flex; gap: 8px }',
      '<main><div class="qty"><button type="button" id="qty-dec" aria-label="Decrease Quantity" disabled>-</button><span id="qty">1</span><button type="button" id="qty-inc" aria-label="Increase Quantity">+</button></div><button type="button" id="export-btn">Export</button></main><script>const exp = document.getElementById("export-btn"); exp.disabled = false; document.getElementById("qty-inc").addEventListener("click", () => {});</script>',
    );
    const unrelatedLive = await runKeptCheck({ before: stepperBeforeUrl, afterPaths: [], afterUrls: [stepperUnrelatedUrl], render: true, engine });
    expect([unrelatedLive.status, unrelatedLive.exitCode, unrelatedLive.broken]).toEqual(['fail', 2, 1]);
  }, 90_000);

  test('glHide/glRestore preserves literal styles, var() shorthands with sibling longhands, concurrent hides in both orders, and unstyled Blink flush in a real browser', async () => {
    const file = writeFixture(
      'glhide-restore.html',
      `<!doctype html><html><head><style>:root { --s: 2px red; --d: underline rgb(0, 0, 255); --r: 3px solid rgb(0, 128, 0); }</style></head><body>
        <p id="p" style="color: rgb(120, 120, 120) !important; text-shadow: 1px 1px 0px rgb(0, 0, 0); -webkit-text-stroke: 2px rgb(255, 0, 0) !important; text-decoration-color: rgb(10, 20, 30) !important; box-shadow: 0px 0px 0px 2px rgb(0, 85, 255) !important;">Sample</p>
        <p id="v" style="-webkit-text-stroke: var(--s); -webkit-text-stroke-color: orange; text-decoration: var(--d); text-decoration-thickness: 4px; outline: var(--r); outline-color: blue;">VarSibling</p>
        <p id="u">Unstyled</p>
        <p id="b" style="color: rgb(10, 20, 30) !important; outline: 2px dashed rgb(40, 50, 60) !important;">Both</p>
        <p id="rb" style="color: rgb(10, 20, 30) !important; outline: 2px dashed rgb(40, 50, 60) !important;">RevBoth</p>
      </body></html>`,
    );
    const choice = engine();
    if (!choice.engine) throw new Error('expected browser engine: ' + choice.error);
    const runner = choice.engine === 'browse' ? (s: RenderSpec) => renderWithBrowse(s, choice.bin) : render;
    const snap = `(() => {
      const p = document.getElementById("p"), v = document.getElementById("v"), u = document.getElementById("u"), b = document.getElementById("b"), rb = document.getElementById("rb");
      const cv = getComputedStyle(v), cb = getComputedStyle(b), crb = getComputedStyle(rb);
      return JSON.stringify({
        pColor: [p.style.getPropertyValue("color"), p.style.getPropertyPriority("color")],
        pTextShadow: [p.style.getPropertyValue("text-shadow"), p.style.getPropertyPriority("text-shadow")],
        pStrokeW: [p.style.getPropertyValue("-webkit-text-stroke-width"), p.style.getPropertyPriority("-webkit-text-stroke-width")],
        pStrokeC: [p.style.getPropertyValue("-webkit-text-stroke-color"), p.style.getPropertyPriority("-webkit-text-stroke-color")],
        pDeco: [p.style.getPropertyValue("text-decoration-color"), p.style.getPropertyPriority("text-decoration-color")],
        pBoxShadow: [p.style.getPropertyValue("box-shadow"), p.style.getPropertyPriority("box-shadow")],
        vStrokeW: cv.webkitTextStrokeWidth,
        vStrokeC: cv.webkitTextStrokeColor,
        vDecoC: cv.textDecorationColor,
        vOutlineStyle: cv.outlineStyle,
        vOutlineColor: cv.outlineColor,
        uHasStyle: u.hasAttribute("style"),
        bColor: [b.style.getPropertyValue("color"), b.style.getPropertyPriority("color")],
        bOutlineStyle: cb.outlineStyle,
        rbColor: [rb.style.getPropertyValue("color"), rb.style.getPropertyPriority("color")],
        rbOutlineStyle: crb.outlineStyle,
      });
    })()`;
    const res = await runner({
      file,
      steps: [
        { kind: 'eval', expression: installScript(), width: 1280, height: 800, deviceScaleFactor: 1, mobile: false, maxInline: 10 },
        { kind: 'eval', expression: snap, width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
        // Same-eval hide+restore of unstyled #u with NO intervening screenshot verifies Blink attribute flush.
        { kind: 'eval', expression: probeScript('(() => { P.hide(P, [{ path: "#u", kind: "text" }]); P.restore(P, [{ path: "#u", kind: "text" }]); const u = document.getElementById("u"); return { has: u.hasAttribute("style"), attr: u.getAttribute("style") }; })()'), width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
        { kind: 'eval', expression: probeScript('P.hide(P, [{ path: "#p", kind: "text" }, { path: "#v", kind: "text" }, { path: "#u", kind: "text" }, { path: "#b", kind: "text" }, { path: "#rb", kind: "text" }])'), width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
        { kind: 'eval', expression: probeScript('P.hide(P, [{ path: "#v", kind: "ring", pad: 4 }, { path: "#b", kind: "ring", pad: 4 }, { path: "#rb", kind: "ring", pad: 4 }])'), width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
        { kind: 'eval', expression: snap, width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
        // Restore text on #p/#v/#u/#b and restore ring FIRST on #rb (exercising if (entry.text)).
        { kind: 'eval', expression: probeScript('P.restore(P, [{ path: "#p", kind: "text" }, { path: "#v", kind: "text" }, { path: "#u", kind: "text" }, { path: "#b", kind: "text" }, { path: "#rb", kind: "ring", pad: 4 }])'), width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
        { kind: 'eval', expression: snap, width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
        { kind: 'eval', expression: probeScript('P.restore(P, [{ path: "#v", kind: "ring", pad: 4 }, { path: "#b", kind: "ring", pad: 4 }, { path: "#rb", kind: "text" }])'), width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
        { kind: 'eval', expression: snap, width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
      ],
    });
    expect(res.ok, res.error).toBe(true);
    const before = JSON.parse(res.evals[1]);
    const sameEvalUnstyled = JSON.parse(res.evals[2]);
    const hidden = JSON.parse(res.evals[5]);
    const afterPartial = JSON.parse(res.evals[7]);
    const afterAll = JSON.parse(res.evals[9]);
    expect(sameEvalUnstyled).toEqual({ has: false, attr: null });
    expect(before.uHasStyle).toBe(false);
    expect(before.vOutlineStyle).toBe('solid');
    expect(before.vStrokeW).toBe('2px');
    expect(hidden.pColor[0]).toBe('transparent');
    expect(hidden.pStrokeW[0]).toBe('0px');
    expect(hidden.vOutlineStyle).toBe('none');
    expect(hidden.bOutlineStyle).toBe('none');
    expect(hidden.rbOutlineStyle).toBe('none');
    // Partial restore: #b text back + ring still hidden; #rb ring back + text still hidden.
    expect(afterPartial.bColor).toEqual(['rgb(10, 20, 30)', 'important']);
    expect(afterPartial.bOutlineStyle).toBe('none');
    expect(afterPartial.rbOutlineStyle).toBe('dashed');
    expect(afterPartial.rbColor).toEqual(['transparent', 'important']);
    expect(afterPartial.uHasStyle).toBe(false);
    // Full restore matches exact pre-hide state.
    expect(afterAll).toEqual(before);
  }, 60_000);

  test('glHide/glRestore restores styles cleanly under strict CSP (style-src self)', async () => {
    writeFixture('csp-vars.css', ':root { --r: 3px solid rgb(0, 128, 0); }\n');
    const file = writeFixture(
      'glhide-csp.html',
      `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="style-src 'self'"><link rel="stylesheet" href="csp-vars.css"></head><body>
        <p id="s">Styled</p>
        <p id="pad">Padded</p>
        <p id="e" style="">EmptyAttr</p>
        <p id="u">Unstyled</p>
        <p id="vo">VarOutline</p>
        <p id="ut">UntouchedVarRing</p>
      </body></html>`,
    );
    const choice = engine();
    if (!choice.engine) throw new Error('expected browser engine: ' + choice.error);
    const runner = choice.engine === 'browse' ? (s: RenderSpec) => renderWithBrowse(s, choice.bin) : render;
    const snap = `(() => {
      const s = document.getElementById("s"), pad = document.getElementById("pad"), e = document.getElementById("e"), u = document.getElementById("u"), vo = document.getElementById("vo"), ut = document.getElementById("ut");
      return JSON.stringify({
        sColor: getComputedStyle(s).color,
        sOutline: getComputedStyle(s).outlineStyle,
        padColor: getComputedStyle(pad).color,
        padPadding: getComputedStyle(pad).paddingTop,
        eColor: getComputedStyle(e).color,
        uColor: getComputedStyle(u).color,
        uOutline: getComputedStyle(u).outlineStyle,
        uHasStyle: u.hasAttribute("style"),
        voOutline: getComputedStyle(vo).outlineStyle,
        voColor: getComputedStyle(vo).outlineColor,
        utOutline: getComputedStyle(ut).outlineStyle,
        utColor: getComputedStyle(ut).outlineColor,
      });
    })()`;
    const res = await runner({
      file,
      steps: [
        { kind: 'eval', expression: installScript(), width: 1280, height: 800, deviceScaleFactor: 1, mobile: false, maxInline: 10 },
        // Apply JS CSSOM styles (permitted under strict CSP style-src 'self') before snapshotting.
        { kind: 'eval', expression: '(() => { const s = document.getElementById("s"); s.style.setProperty("color", "rgb(120, 120, 120)", "important"); s.style.setProperty("outline", "2px dashed rgb(40, 50, 60)", "important"); document.getElementById("pad").style.padding = "8px"; document.getElementById("vo").style.setProperty("outline", "var(--r)", "important"); const ut = document.getElementById("ut"); ut.style.setProperty("outline", "var(--r)"); ut.style.setProperty("outline-color", "blue"); return "ok"; })()', width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
        { kind: 'eval', expression: snap, width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
        // Cycle 1: hide & restore text (including #ut whose ring var()+sibling must remain untouched).
        { kind: 'eval', expression: probeScript('(() => { const items = [{ path: "#s", kind: "text" }, { path: "#pad", kind: "text" }, { path: "#e", kind: "text" }, { path: "#u", kind: "text" }, { path: "#ut", kind: "text" }]; P.hide(P, items); return P.restore(P, items); })()'), width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
        { kind: 'eval', expression: snap, width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
        // Cycle 2: hide & restore ring on #s, originally-unstyled #u, and var()-shorthand #vo (exercising target !== k).
        { kind: 'eval', expression: probeScript('(() => { const items = [{ path: "#s", kind: "ring", pad: 4 }, { path: "#u", kind: "ring", pad: 4 }, { path: "#vo", kind: "ring", pad: 4 }]; P.hide(P, items); return P.restore(P, items); })()'), width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
        { kind: 'eval', expression: snap, width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
      ],
    });
    expect(res.ok, res.error).toBe(true);
    const before = JSON.parse(res.evals[2]);
    const afterText = JSON.parse(res.evals[4]);
    const afterRing = JSON.parse(res.evals[6]);
    expect(before.sColor).toBe('rgb(120, 120, 120)');
    expect(before.sOutline).toBe('dashed');
    expect(before.padPadding).toBe('8px');
    expect(before.uHasStyle).toBe(false);
    expect(before.voOutline).toBe('solid');
    expect(before.voColor).toBe('rgb(0, 128, 0)');
    expect(before.utOutline).toBe('solid');
    expect(before.utColor).toBe('rgb(0, 0, 255)');
    expect(afterText).toEqual(before);
    expect(afterRing).toEqual(before);
  }, 60_000);
});
