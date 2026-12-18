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

  test('glHide/glRestore preserves inline style values, !important priorities, and -webkit-text-stroke colors across browser CSSOM and JSDOM', () => {
    type Entry = { value: string; priority: string };
    const makeStyle = (initial: Record<string, [string, string]>, decomposeStroke: boolean) => {
      const map = new Map<string, Entry>();
      const setProp = (prop: string, value: string, priority = '') => {
        if (decomposeStroke && prop === '-webkit-text-stroke') {
          const parts = value.trim().split(/\s+/);
          map.set('-webkit-text-stroke-width', { value: parts[0] || '0', priority });
          map.set('-webkit-text-stroke-color', { value: parts.slice(1).join(' ') || 'initial', priority });
          return;
        }
        map.set(prop, { value, priority });
      };
      for (const [k, [v, p]] of Object.entries(initial)) setProp(k, v, p);
      return {
        getPropertyValue: (prop: string) => {
          if (decomposeStroke && prop === '-webkit-text-stroke') {
            const w = map.get('-webkit-text-stroke-width');
            const c = map.get('-webkit-text-stroke-color');
            return w && c && w.priority === c.priority ? `${w.value} ${c.value}` : '';
          }
          return map.get(prop)?.value ?? '';
        },
        getPropertyPriority: (prop: string) => {
          if (decomposeStroke && prop === '-webkit-text-stroke') {
            const wp = map.get('-webkit-text-stroke-width')?.priority ?? '';
            const cp = map.get('-webkit-text-stroke-color')?.priority ?? '';
            return wp && wp === cp ? wp : '';
          }
          return map.get(prop)?.priority ?? '';
        },
        setProperty: setProp,
        removeProperty: (prop: string) => {
          if (decomposeStroke && prop === '-webkit-text-stroke') {
            map.delete('-webkit-text-stroke-width');
            map.delete('-webkit-text-stroke-color');
            return '';
          }
          const prev = map.get(prop)?.value ?? '';
          map.delete(prop);
          return prev;
        },
      };
    };
    const makeEl = (initial: Record<string, [string, string]>, decomposeStroke: boolean) => ({
      style: makeStyle(initial, decomposeStroke),
      getBoundingClientRect: () => ({ left: 10, top: 20, right: 110, bottom: 50, width: 100, height: 30 }),
    });

    const textEl = makeEl({
      color: ['#777', 'important'],
      'text-shadow': ['0 1px 2px rgba(0, 0, 0, 0.4)', ''],
      '-webkit-text-stroke': ['2px rgb(255, 0, 0)', 'important'],
      'text-decoration-color': ['#336699', 'important'],
      'outline-style': ['solid', ''],
      'box-shadow': ['0 0 0 2px #0055ff', 'important'],
    }, true);
    const strokeColorOnlyEl = makeEl({ '-webkit-text-stroke-color': ['crimson', ''] }, true);
    const jsdomEl = makeEl({ color: ['#555', 'important'], '-webkit-text-stroke': ['2px red', 'important'] }, false);
    const plainEl = makeEl({}, true);
    const ringEl = makeEl({
      color: ['#222', 'important'],
      'outline-style': ['dashed', 'important'],
      'box-shadow': ['0 2px 4px black', ''],
    }, true);
    // Simulate CSS Custom Properties Level 1 §3.1 pending-substitution shorthands:
    // longhands return "" while shorthand holds var(...), and mutating a longhand clears the shorthand.
    const makeVarShorthandEl = (initial: Record<string, [string, string]>) => {
      const map = new Map<string, Entry>();
      const shorthands: Record<string, string> = {
        '-webkit-text-stroke-width': '-webkit-text-stroke',
        'text-decoration-color': 'text-decoration',
        'outline-style': 'outline',
      };
      for (const [k, [v, p]] of Object.entries(initial)) map.set(k, { value: v, priority: p });
      return {
        style: {
          getPropertyValue: (prop: string) => map.get(prop)?.value ?? '',
          getPropertyPriority: (prop: string) => map.get(prop)?.priority ?? '',
          setProperty: (prop: string, value: string, priority = '') => {
            if (shorthands[prop]) map.delete(shorthands[prop]);
            map.set(prop, { value, priority });
          },
          removeProperty: (prop: string) => { const prev = map.get(prop)?.value ?? ''; map.delete(prop); return prev; },
        },
        getBoundingClientRect: () => ({ left: 10, top: 20, right: 110, bottom: 50, width: 100, height: 30 }),
      };
    };
    const varEl = makeVarShorthandEl({
      '-webkit-text-stroke': ['var(--stroke)', 'important'],
      'text-decoration': ['var(--dec)', ''],
      outline: ['var(--ring)', 'important'],
    });
    const stylelessEl = { getBoundingClientRect: () => ({ left: 0, top: 0, right: 50, bottom: 20, width: 50, height: 20 }) };

    const nodes: Record<string, unknown> = {
      '#text': textEl,
      '#stroke-color': strokeColorOnlyEl,
      '#jsdom': jsdomEl,
      '#plain': plainEl,
      '#ring': ringEl,
      '#var': varEl,
      '#nostyle': stylelessEl,
    };
    const fakeWin = {
      scrollTo: () => {},
      __gstackLint: undefined as unknown,
    };
    const fakeDoc = {
      createElement: () => ({ width: 0, height: 0, getContext: () => ({ clearRect() {}, fillRect() {}, getImageData: () => ({ data: [0, 0, 0, 0] }), fillStyle: '' }) }),
      querySelector: (sel: string) => nodes[sel] ?? null,
    };
    const P = new Function('window', 'document', 'innerWidth', 'scrollY', 'return ' + installScript())(fakeWin, fakeDoc, 1280, 0);

    // Calling restore before hide must not wipe existing inline styles, and missing/styleless elements yield null rects.
    expect(P.restore(P, [{ path: '#text', kind: 'text' }, { path: '#missing', kind: 'text' }, { path: '#nostyle', kind: 'text' }])).toBe(1);
    expect(textEl.style.getPropertyValue('color')).toBe('#777');
    expect(P.hide(P, [{ path: '#missing', kind: 'text' }, { path: '#nostyle', kind: 'text' }])).toEqual([null, null]);

    const textItems = [
      { path: '#text', kind: 'text' },
      { path: '#text', kind: 'text' },
      { path: '#stroke-color', kind: 'text' },
      { path: '#jsdom', kind: 'text' },
      { path: '#plain', kind: 'text' },
      { path: '#var', kind: 'text' },
    ];
    P.hide(P, textItems);

    expect(textEl.style.getPropertyValue('color')).toBe('transparent');
    expect(textEl.style.getPropertyPriority('color')).toBe('important');
    expect(textEl.style.getPropertyValue('-webkit-text-stroke-width')).toMatch(/^0(?:px)?$/);
    expect(textEl.style.getPropertyPriority('-webkit-text-stroke-width')).toBe('important');
    expect(textEl.style.getPropertyValue('-webkit-text-stroke-color')).toBe('rgb(255, 0, 0)');
    expect(textEl.style.getPropertyPriority('-webkit-text-stroke-color')).toBe('important');
    expect(strokeColorOnlyEl.style.getPropertyValue('-webkit-text-stroke-color')).toBe('crimson');
    expect(textEl.style.getPropertyValue('outline-style')).toBe('solid');
    expect(textEl.style.getPropertyValue('box-shadow')).toBe('0 0 0 2px #0055ff');

    P.restore(P, textItems);
    P.restore(P, textItems);

    expect(textEl.style.getPropertyValue('color')).toBe('#777');
    expect(textEl.style.getPropertyPriority('color')).toBe('important');
    expect(textEl.style.getPropertyValue('text-shadow')).toBe('0 1px 2px rgba(0, 0, 0, 0.4)');
    expect(textEl.style.getPropertyPriority('text-shadow')).toBe('');
    expect(textEl.style.getPropertyValue('-webkit-text-stroke-width')).toBe('2px');
    expect(textEl.style.getPropertyPriority('-webkit-text-stroke-width')).toBe('important');
    expect(textEl.style.getPropertyValue('-webkit-text-stroke-color')).toBe('rgb(255, 0, 0)');
    expect(textEl.style.getPropertyPriority('-webkit-text-stroke-color')).toBe('important');
    expect(textEl.style.getPropertyValue('text-decoration-color')).toBe('#336699');
    expect(textEl.style.getPropertyPriority('text-decoration-color')).toBe('important');
    expect(textEl.style.getPropertyValue('outline-style')).toBe('solid');
    expect(textEl.style.getPropertyValue('box-shadow')).toBe('0 0 0 2px #0055ff');
    expect(textEl.style.getPropertyPriority('box-shadow')).toBe('important');

    expect(strokeColorOnlyEl.style.getPropertyValue('-webkit-text-stroke-width')).toBe('');
    expect(strokeColorOnlyEl.style.getPropertyValue('-webkit-text-stroke-color')).toBe('crimson');

    expect(jsdomEl.style.getPropertyValue('color')).toBe('#555');
    expect(jsdomEl.style.getPropertyPriority('color')).toBe('important');
    expect(jsdomEl.style.getPropertyValue('-webkit-text-stroke')).toBe('2px red');
    expect(jsdomEl.style.getPropertyPriority('-webkit-text-stroke')).toBe('important');
    expect(jsdomEl.style.getPropertyValue('-webkit-text-stroke-width')).toBe('');

    for (const k of ['color', 'text-shadow', '-webkit-text-stroke-width', 'text-decoration-color']) {
      expect(plainEl.style.getPropertyValue(k)).toBe('');
      expect(plainEl.style.getPropertyPriority(k)).toBe('');
    }

    expect(varEl.style.getPropertyValue('-webkit-text-stroke')).toBe('var(--stroke)');
    expect(varEl.style.getPropertyPriority('-webkit-text-stroke')).toBe('important');
    expect(varEl.style.getPropertyValue('text-decoration')).toBe('var(--dec)');
    expect(varEl.style.getPropertyPriority('text-decoration')).toBe('');
    expect(varEl.style.getPropertyValue('-webkit-text-stroke-width')).toBe('');
    expect(varEl.style.getPropertyValue('text-decoration-color')).toBe('');
    expect(varEl.style.getPropertyValue('outline')).toBe('var(--ring)');

    const ringItems = [{ path: '#ring', kind: 'ring', pad: 4 }, { path: '#var', kind: 'ring', pad: 4 }];
    P.hide(P, ringItems);
    expect(ringEl.style.getPropertyValue('outline-style')).toBe('none');
    expect(ringEl.style.getPropertyPriority('outline-style')).toBe('important');
    expect(ringEl.style.getPropertyValue('box-shadow')).toBe('none');
    expect(ringEl.style.getPropertyPriority('box-shadow')).toBe('important');
    expect(ringEl.style.getPropertyValue('color')).toBe('#222');

    P.restore(P, ringItems);
    expect(ringEl.style.getPropertyValue('outline-style')).toBe('dashed');
    expect(ringEl.style.getPropertyPriority('outline-style')).toBe('important');
    expect(ringEl.style.getPropertyValue('box-shadow')).toBe('0 2px 4px black');
    expect(ringEl.style.getPropertyPriority('box-shadow')).toBe('');
    expect(ringEl.style.getPropertyValue('color')).toBe('#222');
    expect(ringEl.style.getPropertyPriority('color')).toBe('important');
    expect(varEl.style.getPropertyValue('outline')).toBe('var(--ring)');
    expect(varEl.style.getPropertyPriority('outline')).toBe('important');
    expect(varEl.style.getPropertyValue('outline-style')).toBe('');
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

  test('glHide/glRestore preserves inline color, !important priority, and -webkit-text-stroke in a real browser', async () => {
    const file = writeFixture(
      'glhide-restore.html',
      '<!doctype html><html><body><p id="p" style="color: rgb(120, 120, 120) !important; text-shadow: 1px 1px 0px rgb(0, 0, 0); -webkit-text-stroke: 2px rgb(255, 0, 0) !important; text-decoration-color: rgb(10, 20, 30) !important; box-shadow: 0px 0px 0px 2px rgb(0, 85, 255) !important;">Sample</p></body></html>',
    );
    const choice = engine();
    if (!choice.engine) throw new Error('expected browser engine: ' + choice.error);
    const runner = choice.engine === 'browse' ? (s: RenderSpec) => renderWithBrowse(s, choice.bin) : render;
    const res = await runner({
      file,
      steps: [
        { kind: 'eval', expression: installScript(), width: 1280, height: 800, deviceScaleFactor: 1, mobile: false, maxInline: 10 },
        { kind: 'eval', expression: probeScript('P.hide(P, [{ path: "#p", kind: "text" }])'), width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
        { kind: 'eval', expression: '(() => { const p = document.getElementById("p"); return JSON.stringify({ color: p.style.getPropertyValue("color"), strokeW: p.style.getPropertyValue("-webkit-text-stroke-width"), strokeC: p.style.getPropertyValue("-webkit-text-stroke-color"), shadow: p.style.getPropertyValue("box-shadow") }); })()', width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
        { kind: 'eval', expression: probeScript('P.restore(P, [{ path: "#p", kind: "text" }])'), width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
        { kind: 'eval', expression: '(() => { const p = document.getElementById("p"); return JSON.stringify({ color: [p.style.getPropertyValue("color"), p.style.getPropertyPriority("color")], textShadow: [p.style.getPropertyValue("text-shadow"), p.style.getPropertyPriority("text-shadow")], strokeW: [p.style.getPropertyValue("-webkit-text-stroke-width"), p.style.getPropertyPriority("-webkit-text-stroke-width")], strokeC: [p.style.getPropertyValue("-webkit-text-stroke-color"), p.style.getPropertyPriority("-webkit-text-stroke-color")], deco: [p.style.getPropertyValue("text-decoration-color"), p.style.getPropertyPriority("text-decoration-color")], boxShadow: [p.style.getPropertyValue("box-shadow"), p.style.getPropertyPriority("box-shadow")] }); })()', width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
      ],
    });
    expect(res.ok, res.error).toBe(true);
    const hidden = JSON.parse(res.evals[2]);
    expect(hidden.color).toBe('transparent');
    expect(hidden.strokeW).toBe('0px');
    expect(hidden.strokeC).toBe('rgb(255, 0, 0)');
    expect(hidden.shadow).toContain('rgb(0, 85, 255)');
    const restored = JSON.parse(res.evals[4]);
    expect(restored.color).toEqual(['rgb(120, 120, 120)', 'important']);
    expect(restored.textShadow[1]).toBe('');
    expect(restored.textShadow[0]).toContain('1px');
    expect(restored.strokeW).toEqual(['2px', 'important']);
    expect(restored.strokeC).toEqual(['rgb(255, 0, 0)', 'important']);
    expect(restored.deco).toEqual(['rgb(10, 20, 30)', 'important']);
    expect(restored.boxShadow[1]).toBe('important');
    expect(restored.boxShadow[0]).toContain('rgb(0, 85, 255)');
  }, 60_000);
});
