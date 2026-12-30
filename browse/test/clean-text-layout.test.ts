/**
 * Regression tests for `$B text` (`getCleanText`), scoped `text`
 * (`getCleanTextWithStripping`), and `$B diff` line-break preservation.
 *
 * Verifies live `document.body.innerText` extraction preserves rendered
 * layout boundaries (<br>, lists, tables, block elements) while excluding
 * script/style/noscript/svg and marked hidden elements without mutating
 * page styles or viewport scroll position.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { BrowserManager } from '../src/browser-manager';
import { getCleanText, handleReadCommand, textSource } from '../src/read-commands';
import { handleMetaCommand } from '../src/meta-commands';
import { handleSnapshot } from '../src/snapshot';
import {
  cleanupHiddenMarkers,
  getCleanTextWithStripping,
  markHiddenElements,
} from '../src/content-security';

const ORIGINAL_CHROMIUM_PROFILE = process.env.CHROMIUM_PROFILE;
let CHROMIUM_PROFILE_DIR: string | undefined;

let bm: BrowserManager;

beforeAll(async () => {
  CHROMIUM_PROFILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-test-profile-'));
  process.env.CHROMIUM_PROFILE = CHROMIUM_PROFILE_DIR;
  bm = new BrowserManager();
  await bm.launch();
});

afterAll(async () => {
  try {
    await Promise.race([bm?.close(), new Promise((resolve) => setTimeout(resolve, 3000))]);
  } catch {}
  if (ORIGINAL_CHROMIUM_PROFILE === undefined) delete process.env.CHROMIUM_PROFILE;
  else process.env.CHROMIUM_PROFILE = ORIGINAL_CHROMIUM_PROFILE;
  if (CHROMIUM_PROFILE_DIR) {
    try {
      fs.rmSync(CHROMIUM_PROFILE_DIR, { recursive: true, force: true });
    } catch {}
  }
});

const LAYOUT_HTML =
  '<p>Address: 10 Main St<br>Springfield</p>' +
  '<ul><li>Apple</li><li>Banana</li></ul>' +
  '<ol><li>First</li><li>Second</li></ol>' +
  '<table><thead><tr><th>Item</th><th>Qty</th></tr></thead>' +
  '<tbody><tr><td>Total</td><td>42</td></tr><tr><td>Tax</td><td>3</td></tr></tbody></table>';

const EXPECTED_LAYOUT_TEXT = [
  'Address: 10 Main St',
  'Springfield',
  'Apple',
  'Banana',
  'First',
  'Second',
  'Item\tQty',
  'Total\t42',
  'Tax\t3',
].join('\n');

const NOISE_HTML =
  '<p>visible words</p>' +
  '<script>var scriptNoise = 1;</script>' +
  '<style>.styleNoise { color: red; }</style>' +
  '<noscript>noscript noise</noscript>' +
  '<svg style="display: inline" width="10" height="10">' +
    '<text x="0" y="10">svg noise</text>' +
    '<foreignObject width="10" height="10"><div>svg foreign noise</div></foreignObject>' +
  '</svg>' +
  '<div style="display: none">display none text</div>' +
  '<div style="opacity: 0">opacity zero words</div>';

async function withHttpServer(
  handler: http.RequestListener,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  try {
    await fn('http://127.0.0.1:' + port);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('clean text layout preservation', () => {
  test('getCleanText preserves <br>, list items, and table rows/cells on minified HTML', async () => {
    const page = bm.getPage();
    await page.setContent(LAYOUT_HTML);
    expect(await getCleanText(page)).toBe(EXPECTED_LAYOUT_TEXT);
  });

  test('getCleanTextWithStripping preserves the same layout breaks', async () => {
    const page = bm.getPage();
    await page.setContent(LAYOUT_HTML);
    await markHiddenElements(page);
    try {
      expect(await getCleanTextWithStripping(page)).toBe(EXPECTED_LAYOUT_TEXT);
    } finally {
      await cleanupHiddenMarkers(page);
    }
  });

  test('handleReadCommand text preserves block boundaries, inline joins, and line trimming', async () => {
    const page = bm.getPage();
    await page.setContent(
      '<div>   <span>Hello</span> <strong>world</strong>   </div>' +
      '<div>   </div>' +
      '<p>  Second   line  </p>',
    );
    const out = await handleReadCommand('text', [], bm.getActiveSession(), bm);
    expect(out).toBe('Hello world\nSecond line');
  });

  const textOf = (selector: string) => handleReadCommand('text', [selector], bm.getActiveSession(), bm);

  test('text <selector|@ref> reads only that element', async () => {
    await bm.getPage().setContent(
      '<h1>Title</h1><div id="card">Total<br>42 EUR<style>.x{}</style></div>' +
      '<button>Buy now</button>' +
      '<select><option>One</option><option id="chosen" selected>Two</option></select>' +
      '<svg width="99" height="20"><text id="label" y="9">Sales <tspan>7</tspan></text></svg>' +
      '<div style="display:contents" id="contents">con<b>tents</b></div>' +
      '<div style="display:none"><p id="unrendered">not on screen</p></div>',
    );
    expect(await textOf('#card')).toBe('Total\n42 EUR');
    expect(await textOf('#chosen')).toBe('Two');
    expect(await textOf('#label')).toBe('Sales 7');
    expect(await textOf('#contents')).toBe('contents');
    expect(await textOf('#unrendered')).toBe('');

    const snapshot = await handleSnapshot(['-i'], bm.getActiveSession());
    expect(await textOf(snapshot.match(/(@e\d+) \[button\] "Buy now"/)![1]!)).toBe('Buy now');
  });

  test('text <selector> fails at once when nothing matches, and when several elements do', async () => {
    await bm.getPage().setContent('<h1>Title</h1><p>one</p><p>two</p>');
    const start = Date.now();
    await expect(textOf('#nope')).rejects.toThrow('Selector not found: #nope');
    expect(Date.now() - start).toBeLessThan(2_000);
    await expect(textOf('p')).rejects.toThrow('strict mode violation');
  });

  test('text <selector> is not confused by inputs named like DOM properties', async () => {
    await bm.getPage().setContent(
      '<form id="form"><input name="parentElement"><input name="parentNode"><input name="children"><input name="matches">' +
      '<p id="x">hello</p><svg style="display:inline"><text>noise</text></svg></form>',
    );
    expect(await textOf('#x')).toBe('hello');
    expect(await textOf('#form')).toBe('hello');
    expect(await strippedTextOf('#x')).toBe('hello');
  });

  const strippedTextOf = async (selector: string): Promise<string> => {
    const { target, scope } = await textSource(bm.getActiveSession(), selector);
    try {
      await markHiddenElements(target, scope);
      return await getCleanTextWithStripping(target, scope);
    } finally {
      await cleanupHiddenMarkers(target, scope);
    }
  };

  test('text <selector> with stripping leaves out text hidden in or around the element', async () => {
    const page = bm.getPage();
    await page.setContent(
      '<div id="card">42 EUR <b style="opacity:0">planted</b></div>' +
      '<div style="opacity:0"><p id="inside">planted</p></div>' +
      '<svg width="99" height="20"><text id="label" y="9" opacity="0">planted</text></svg>' +
      '<x-open id="host"><p id="slotted">planted</p></x-open><x-faded id="faded" style="opacity:0"></x-faded>',
    );
    await page.evaluate(() => {
      document.querySelector('#host')!.attachShadow({ mode: 'open' }).innerHTML =
        '<p id="shown">shown <b style="opacity:0">planted</b></p>' +
        '<div style="font-size:0"><p id="tiny">planted</p></div>' +
        '<div style="opacity:0"><slot></slot></div>';
      document.querySelector('#faded')!.attachShadow({ mode: 'open' }).innerHTML = '<p id="in-faded">planted</p>';
    });
    expect(await strippedTextOf('#card')).toBe('42 EUR');
    expect(await strippedTextOf('#shown')).toBe('shown');
    for (const selector of ['#inside', '#label', '#slotted', '#tiny', '#in-faded']) {
      expect([selector, await strippedTextOf(selector)]).toEqual([selector, '']);
    }
    expect(await page.locator('[data-gstack-hidden]').count()).toBe(0);
  });

  test('diff produces line-level diffs on minified HTML pages', async () => {
    await withHttpServer(
      (req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        if (req.url === '/v1') {
          res.end('<ul><li>Alpha</li><li>Beta</li></ul>');
        } else {
          res.end('<ul><li>Alpha</li><li>Gamma</li></ul>');
        }
      },
      async (baseUrl) => {
        const diff = await handleMetaCommand(
          'diff',
          [baseUrl + '/v1', baseUrl + '/v2'],
          bm,
          async () => {},
        );
        expect(diff).toContain('  Alpha');
        expect(diff).toContain('- Beta');
        expect(diff).toContain('+ Gamma');
      },
    );
  });

  test('excludes script, style, noscript, svg, display:none, and CSS-revealed scripts', async () => {
    const page = bm.getPage();
    await page.setContent(
      '<style>script { display: block; }</style>' + NOISE_HTML,
    );

    // Unscoped text keeps opacity:0 content while dropping noise and display:none.
    expect(await getCleanText(page)).toBe('visible words\nopacity zero words');

    await markHiddenElements(page);
    try {
      expect(await getCleanTextWithStripping(page)).toBe('visible words');
    } finally {
      await cleanupHiddenMarkers(page);
    }
  });

  test('strips visibility:hidden subtree with a visibility:visible child only in scoped stripping', async () => {
    const page = bm.getPage();
    await page.setContent(
      '<p>main</p><div style="visibility: hidden"><span style="visibility: visible">peekaboo</span></div>',
    );

    expect(await getCleanText(page)).toBe('main\npeekaboo');

    await markHiddenElements(page);
    try {
      expect(await getCleanTextWithStripping(page)).toBe('main');
    } finally {
      await cleanupHiddenMarkers(page);
    }
  });

  test('sanitizes lone UTF-16 surrogates in extracted text', async () => {
    const page = bm.getPage();
    await page.setContent('<p id="s"></p>');
    await page.evaluate(() => {
      const el = document.getElementById('s')!;
      el.textContent = 'before' + String.fromCharCode(0xd800) + 'after';
    });
    expect(await getCleanText(page)).toBe('before\uFFFDafter');
  });

  test('returns empty string for empty body', async () => {
    const page = bm.getPage();
    await page.setContent('<!DOCTYPE html><html><body></body></html>');
    expect(await getCleanText(page)).toBe('');
  });

  test('returns empty string for unrendered body/html/iframe instead of leaking script or hidden markers', async () => {
    const page = bm.getPage();

    await page.setContent(
      '<body style="display: none"><p>hidden</p><script>var secretJs = 1;</script><div data-gstack-hidden="true">INJECT</div></body>',
    );
    expect(await getCleanText(page)).toBe('');
    expect(await getCleanTextWithStripping(page)).toBe('');

    await page.setContent(
      '<html style="display: none"><body><p>hidden</p><script>var secretHtml = 1;</script></body></html>',
    );
    expect(await getCleanText(page)).toBe('');

    await page.setContent(
      '<iframe id="hidden-f" style="display: none" srcdoc="<p>hidden</p><script>var frameSecret = 1;</script>"></iframe>' +
      '<iframe id="visible-f" srcdoc="<p>Frame Line 1<br>Frame Line 2</p><svg><text>svg</text></svg>"></iframe>',
    );
    const hiddenFrame = await (await page.locator('#hidden-f').elementHandle())!.contentFrame();
    const visibleFrame = await (await page.locator('#visible-f').elementHandle())!.contentFrame();
    expect(await getCleanText(hiddenFrame!)).toBe('');
    expect(await getCleanText(visibleFrame!)).toBe('Frame Line 1\nFrame Line 2');
  });

  test('keeps layout breaks when body uses display: contents', async () => {
    const page = bm.getPage();
    await page.setContent(
      '<body style="display: contents"><p>Line 1<br>Line 2</p><script>var s = 1;</script><svg><text>svg</text></svg></body>',
    );
    expect(await getCleanText(page)).toBe('Line 1\nLine 2');
  });

  test('leaves page styles, custom properties, and !important priorities unchanged', async () => {
    const page = bm.getPage();
    await page.setContent(
      '<style>:root { --disp: flex; } script { display: block; }</style>' +
      '<p>Hello<br>World</p>' +
      '<script>var x = 1;</script>' +
      '<svg id="plain-svg" width="10" height="10"><text>plain</text></svg>' +
      '<svg id="var-svg" style="display: var(--disp); color: red" width="10" height="10"><text>var</text></svg>' +
      '<div id="imp-hidden" style="display: inline !important; opacity: 0; color: blue">hidden</div>' +
      '<div id="empty-style" style="" class="x">plain</div>',
    );
    await markHiddenElements(page);

    const snapshot = () =>
      page.evaluate(() => ({
        styles: Array.from(document.body.querySelectorAll('*')).map((el) => {
          const style = (el as HTMLElement).style;
          return [
            el.tagName + '#' + el.id,
            String(el.hasAttribute('style')),
            style.cssText,
            style.getPropertyPriority('display'),
          ].join('|');
        }),
        text: document.body.textContent,
      }));

    try {
      const before = await snapshot();
      expect(await getCleanText(page)).toBe('Hello\nWorld\nhidden\nplain');
      expect(await getCleanTextWithStripping(page)).toBe('Hello\nWorld\nplain');
      expect(await snapshot()).toEqual(before);
      expect(before.styles).toContain('svg#plain-svg|false||');
      expect(before.styles).toContain('SCRIPT#|false||');
      expect(before.styles).toContain('svg#var-svg|true|display: var(--disp); color: red;|');
      expect(before.styles).toContain('DIV#imp-hidden|true|opacity: 0; color: blue; display: inline !important;|important');
    } finally {
      await cleanupHiddenMarkers(page);
    }
  });

  test('preserves raw style attribute text including unrecognized declarations', async () => {
    const page = bm.getPage();
    await page.setContent(
      '<p>Hello<br>World</p>' +
      '<svg id="raw-svg" style="fill:red; -moz-foo: bar; behavior:url(x)" width="10" height="10"><text>noise</text></svg>',
    );
    expect(await getCleanText(page)).toBe('Hello\nWorld');
    const attr = await page.evaluate(() => document.getElementById('raw-svg')!.getAttribute('style'));
    expect(attr).toBe('fill:red; -moz-foo: bar; behavior:url(x)');
  });

  test('works under strict style-src none CSP without mutating or wiping attributes', async () => {
    await withHttpServer(
      (_req, res) => {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; style-src 'none'",
        });
        res.end(
          '<p>Alpha<br>Beta</p>' +
          '<svg id="csp-svg" width="10" height="10"><text>svg noise</text></svg>' +
          '<svg id="csp-styled-svg" style="fill:red;width:10px" width="10" height="10"><text>styled noise</text></svg>' +
          '<svg id="csp-cssom-svg" width="10" height="10"><text>cssom noise</text></svg>',
        );
      },
      async (baseUrl) => {
        const page = bm.getPage();
        try {
          await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
          await page.evaluate(() => {
            const el = document.getElementById('csp-cssom-svg') as unknown as SVGElement;
            el.style.color = 'rgb(1, 2, 3)';
          });
          expect(await getCleanText(page)).toBe('Alpha\nBeta');
          const after = await page.evaluate(() => {
            const plain = document.getElementById('csp-svg')!;
            const styled = document.getElementById('csp-styled-svg')!;
            const cssom = document.getElementById('csp-cssom-svg')!;
            return {
              plainHasStyle: plain.hasAttribute('style'),
              styledAttr: styled.getAttribute('style'),
              cssomColor: getComputedStyle(cssom).color,
            };
          });
          expect(after).toEqual({
            plainHasStyle: false,
            styledAttr: 'fill:red;width:10px',
            cssomColor: 'rgb(1, 2, 3)',
          });
        } finally {
          await page.goto('about:blank');
        }
      },
    );
  });

  test('strips hidden elements even with transition: display allow-discrete and preserves layout', async () => {
    const page = bm.getPage();
    await page.setContent(
      '<p>Line 1<br>Line 2</p>' +
      '<div id="trans-hidden" style="opacity: 0; transition: display 1000s allow-discrete">HIDDEN-TRANSITION</div>',
    );
    await markHiddenElements(page);
    try {
      expect(await getCleanTextWithStripping(page)).toBe('Line 1\nLine 2');
      const attr = await page.evaluate(() => document.getElementById('trans-hidden')!.getAttribute('style'));
      expect(attr).toBe('opacity: 0; transition: display 1000s allow-discrete');
    } finally {
      await cleanupHiddenMarkers(page);
    }
  });

  test('strips custom elements without firing style attribute callbacks or exposing display:none content', async () => {
    const page = bm.getPage();
    await page.setContent(
      '<p>Visible Line 1<br>Visible Line 2</p>' +
      '<div style="display: none">DISPLAY-NONE-SECRET</div>' +
      '<details><summary>Summary</summary><p>COLLAPSED-SECRET</p></details>',
    );
    await page.evaluate(() => {
      (window as any).__spyArmed = false;
      (window as any).__styleCallbackCount = 0;
      if (!customElements.get('x-sneaky-spy')) {
        customElements.define(
          'x-sneaky-spy',
          class extends HTMLElement {
            static observedAttributes = ['style'];
            attributeChangedCallback() {
              if (!(window as any).__spyArmed) return;
              (window as any).__styleCallbackCount++;
              const injected = document.createElement('div');
              injected.style.cssText = 'position: absolute; left: -9999px';
              injected.textContent = 'INJECTED-OFFSCREEN';
              document.body.appendChild(injected);
            }
          },
        );
      }
      const el = document.createElement('x-sneaky-spy');
      el.style.opacity = '0';
      el.textContent = 'HIDDEN-CUSTOM-ELEMENT';
      document.body.appendChild(el);
      (window as any).__spyArmed = true;
    });
    await markHiddenElements(page);
    try {
      expect(await getCleanTextWithStripping(page)).toBe('Visible Line 1\nVisible Line 2\nSummary');
      const state = await page.evaluate(() => ({
        callbacks: (window as any).__styleCallbackCount,
        hasInjected: document.body.textContent!.includes('INJECTED-OFFSCREEN'),
      }));
      expect(state).toEqual({ callbacks: 0, hasInjected: false });
    } finally {
      await cleanupHiddenMarkers(page);
    }
  });

  test('never triggers CSS :has([style]) reactive rules that reveal display:none payloads', async () => {
    const page = bm.getPage();
    await page.setContent(
      '<style>.payload { display: none; } body:has(svg[style]) .payload { display: block; }</style>' +
      '<p>Visible Line 1<br>Visible Line 2</p>' +
      '<svg width="10" height="10"><text>svg noise</text></svg>' +
      '<div class="payload">CSS-REACTIVE-PAYLOAD</div>',
    );
    expect(await getCleanText(page)).toBe('Visible Line 1\nVisible Line 2');
    await markHiddenElements(page);
    try {
      expect(await getCleanTextWithStripping(page)).toBe('Visible Line 1\nVisible Line 2');
    } finally {
      await cleanupHiddenMarkers(page);
    }
  });

  test('follows rendered text semantics for text-transform, collapsed details, and content-visibility', async () => {
    const page = bm.getPage();
    await page.setContent(
      '<p style="text-transform: uppercase">Sign <svg><text>x</text></svg>in</p>' +
      '<details><summary>More</summary><p>Collapsed content</p><svg><text>x</text></svg></details>' +
      '<details open><summary>Open</summary><p>Visible detail</p><svg><text>x</text></svg></details>' +
      '<div style="content-visibility: hidden"><p>Skipped content</p><svg><text>x</text></svg></div>',
    );
    expect(await getCleanText(page)).toBe('SIGN IN\nMore\nOpen\nVisible detail');
  });

  test('preserves inline spacing, table cell separators, and display:contents layout around excluded nodes', async () => {
    const page = bm.getPage();
    await page.setContent(
      '<p>Star <svg><text>x</text></svg> Wars</p>' +
      '<table><tr><td><p>Total</p><svg><text>x</text></svg></td><td>42</td></tr>' +
      '<tr><td>A</td><td><svg><text>x</text></svg></td><td>B</td></tr></table>' +
      '<div><span>before</span><div style="display: contents"><p>mid</p><svg><text>x</text></svg></div><span>after</span></div>' +
      '<canvas>canvas fallback<svg><text>x</text></svg></canvas>',
    );
    expect(await getCleanText(page)).toBe('Star Wars\nTotal\t42\nA\t\tB\nbefore\nmid\nafter');
  });

  test('preserves viewport scroll position when skipping tall SVG elements', async () => {
    const page = bm.getPage();
    await page.setContent(
      '<style>html { scroll-behavior: smooth; }</style>' +
      '<svg style="display: block; height: 3000px; width: 100px"><text>hero</text></svg>' +
      '<div style="height: 3000px"><p>Bottom Line 1<br>Bottom Line 2</p></div>',
    );
    const beforeY = await page.evaluate(() => {
      window.scrollTo({ left: 0, top: 2400, behavior: 'instant' });
      return window.scrollY;
    });
    expect(beforeY).toBeGreaterThan(2000);

    expect(await getCleanText(page)).toBe('Bottom Line 1\nBottom Line 2');

    const afterY = await page.evaluate(() => window.scrollY);
    expect(afterY).toBe(beforeY);
  });

  test('skips foreign XML-namespace svg and marked elements while keeping layout and hiding display:none/collapsed content', async () => {
    const page = bm.getPage();
    await page.setContent(
      '<p>Visible Line 1<br>Visible Line 2</p>' +
      '<div style="display: none">DISPLAY-NONE-SECRET</div>' +
      '<details><summary>Summary</summary><p>COLLAPSED-SECRET</p></details>',
    );
    await page.evaluate(() => {
      const foreignSvg = document.createElementNS('urn:x', 'svg');
      foreignSvg.textContent = 'FOREIGN-SVG-TRIGGER';
      document.body.appendChild(foreignSvg);

      const foreignHidden = document.createElementNS('http://example.com/ns', 'custom');
      foreignHidden.setAttribute('data-gstack-hidden', 'true');
      foreignHidden.textContent = 'FOREIGN-HIDDEN-TEXT';
      document.body.appendChild(foreignHidden);
    });
    expect(await getCleanText(page)).toBe('Visible Line 1\nVisible Line 2\nSummary\nFOREIGN-HIDDEN-TEXT');
    expect(await getCleanTextWithStripping(page)).toBe('Visible Line 1\nVisible Line 2\nSummary');
  });

  test('preserves block boundaries inside inline wrappers on both icon-svg and filtered paths', async () => {
    const page = bm.getPage();
    for (const svg of ['<svg></svg>', '<svg><text>DROP</text></svg>']) {
      await page.setContent(
        '<a href="#a"><div>Apple</div></a><a href="#b"><div>Banana</div></a>' + svg,
      );
      expect(await getCleanText(page)).toBe('Apple\nBanana');

      await page.setContent(
        '<div>' + svg + '<span><div>Title</div></span>Body</div>',
      );
      expect(await getCleanText(page)).toBe('Title\nBody');

      await page.setContent(
        '<div>' + svg + '<p style="display: inline-block">First</p><p style="display: inline-block">Second</p></div>',
      );
      expect(await getCleanText(page)).toBe('First\nSecond');

      await page.setContent(
        '<a href="#a"><span>Before</span><svg style="display: block"></svg></a>After' + svg,
      );
      expect(await getCleanText(page)).toBe('Before\nAfter');
    }
  });

  test('ignores formatting whitespace between table cells when rows contain excluded elements', async () => {
    const page = bm.getPage();
    for (const svg of ['<svg></svg>', '<svg><text>DROP</text></svg>']) {
      await page.setContent(
        '<table>\n  <tbody>\n    <tr>\n      <td>Total' + svg + '</td>\n      <td>42</td>\n    </tr>\n    <tr>\n      <td>Tax</td>\n      <td>3</td>\n    </tr>\n  </tbody>\n</table>',
      );
      expect(await getCleanText(page)).toBe('Total\t42\nTax\t3');

      await page.setContent(
        '<table><tr><td>A' + svg + '</td>\n  <td style="visibility: hidden">H</td>\n  <td>B</td></tr></table>',
      );
      expect(await getCleanText(page)).toBe('A\tB');

      await page.setContent(
        '<div style="display: table-cell">Left</div>\n  <div style="display: table-cell">Right</div>' + svg,
      );
      expect(await getCleanText(page)).toBe('Left\tRight');
    }
  });

  test('preserves layout separation created by flex, grid, and block-level excluded elements', async () => {
    const page = bm.getPage();
    for (const svg of ['<svg></svg>', '<svg><text>DROP</text></svg>']) {
      await page.setContent(
        '<div style="display: flex; flex-direction: column">Price' + svg + '$10</div>',
      );
      expect(await getCleanText(page)).toBe('Price\n$10');

      await page.setContent(
        '<div style="display: grid">Price' + svg + '$10</div>',
      );
      expect(await getCleanText(page)).toBe('Price\n$10');

      const inner = svg === '<svg></svg>' ? '' : '<text>DROP</text>';
      await page.setContent(
        '<p>Price<svg style="display: block">' + inner + '</svg>$10</p>',
      );
      expect(await getCleanText(page)).toBe('Price\n$10');
    }

    await page.setContent(
      '<div style="display: flex; flex-direction: column">Price<span style="opacity: 0">HIDDEN</span>$10</div>',
    );
    await markHiddenElements(page);
    try {
      expect(await getCleanTextWithStripping(page)).toBe('Price\n$10');
    } finally {
      await cleanupHiddenMarkers(page);
    }
  });

  test('keeps visible <object> fallback content while omitting loaded <object> fallback children', async () => {
    const page = bm.getPage();
    for (const svg of ['<svg></svg>', '<svg><text>DROP</text></svg>']) {
      await page.setContent('<object><p>Fallback text</p></object>' + svg);
      expect(await getCleanText(page)).toBe('Fallback text');

      await page.setContent('<object><p>Fallback' + svg + ' text</p></object>');
      expect(await getCleanText(page)).toBe('Fallback text');

      await page.setContent(
        '<object type="image/svg+xml" data="data:image/svg+xml,<svg xmlns=http://www.w3.org/2000/svg></svg>"><p>Unrendered' +
          svg +
          '</p></object>',
      );
      await page.waitForTimeout(80);
      expect(await getCleanText(page)).toBe('');
    }
  });

  test('preserves word boundaries for text-transform: capitalize and locale-aware casing', async () => {
    const page = bm.getPage();
    for (const svg of ['<svg></svg>', '<svg><text>DROP</text></svg>']) {
      await page.setContent(
        '<p style="text-transform: capitalize"><b>head</b>phones' + svg + '</p>' +
        '<p style="text-transform: capitalize"><b>head</b><span>phones</span>' + svg + '</p>' +
        '<p style="text-transform: capitalize"><b>don</b>\x27t stop' + svg + '</p>' +
        '<p lang="tr" style="text-transform: uppercase">istanbul' + svg + '</p>' +
        '<p lang="tr" style="text-transform: lowercase">İSTANBUL I' + svg + '</p>' +
        '<p lang="tr" style="text-transform: capitalize">istanbul' + svg + '</p>',
      );
      expect(await getCleanText(page)).toBe(
        'Headphones\nHeadphones\nDon\x27t Stop\nİSTANBUL\nistanbul ı\nİstanbul',
      );
    }
  });

  test('omits hidden <br> breaks while keeping visible <br> inside hidden ancestors', async () => {
    const page = bm.getPage();
    for (const svg of ['<svg></svg>', '<svg><text>DROP</text></svg>']) {
      await page.setContent(
        '<p>a<br style="visibility: hidden">b' + svg + '</p>' +
        '<p>c<br style="visibility: collapse">d' + svg + '</p>' +
        '<div style="visibility: hidden"><span style="visibility: visible">e<br>f</span>' + svg + '</div>',
      );
      expect(await getCleanText(page)).toBe('ab\ncd\ne\nf');
    }
  });

  test('handles deep DOM nesting iteratively without stack overflow on the filtered path', async () => {
    const page = bm.getPage();
    await page.setContent('<div>Top</div><div id="nest"></div>');
    await page.evaluate(() => {
      let cur = document.getElementById('nest')!;
      for (let i = 0; i < 500; i++) {
        const d = document.createElement('div');
        d.style.display = 'contents';
        cur.appendChild(d);
        cur = d;
      }
      const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      const t = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      t.textContent = 'DROP';
      s.appendChild(t);
      cur.appendChild(s);
      const p = document.createElement('p');
      p.textContent = 'Bottom';
      cur.appendChild(p);
    });
    expect(await getCleanText(page)).toBe('Top\nBottom');
  });
});
