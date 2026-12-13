/**
 * `text` (getCleanText) and the scoped-token `text` (getCleanTextWithStripping)
 * read innerText. They used to read it from a detached clone of <body>, which
 * is never rendered, so innerText fell back to textContent and every
 * layout line break was lost: "10 Main St<br>Springfield" came out as
 * "10 Main StSpringfield", list items and table cells ran together.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { BrowserManager } from '../src/browser-manager';
import { getCleanText } from '../src/read-commands';
import { cleanupHiddenMarkers, getCleanTextWithStripping, markHiddenElements } from '../src/content-security';

const LAYOUT =
  '<p>Address: 10 Main St<br>Springfield</p>' +
  '<ul><li>Apple</li><li>Banana</li></ul>' +
  '<table><tr><td>Total</td><td>42</td></tr></table>';
const LAYOUT_TEXT = 'Address: 10 Main St\nSpringfield\nApple\nBanana\nTotal\t42';

const NOISE =
  '<p>visible words</p>' +
  '<script>var scriptNoise = 1;</script>' +
  '<style>.styleNoise { color: red; }</style>' +
  '<noscript>noscript noise</noscript>' +
  '<svg style="display: inline" width="10" height="10"><text x="0" y="10">svg noise</text></svg>' +
  '<div style="opacity: 0">hidden injection words</div>';

let bm: BrowserManager;

beforeAll(async () => {
  bm = new BrowserManager();
  await bm.launch();
});

afterAll(async () => {
  try { await Promise.race([bm?.close(), new Promise((resolve) => setTimeout(resolve, 3000))]); } catch {}
});

describe('text keeps the page layout', () => {
  test('getCleanText breaks lines at <br>, list items and table cells', async () => {
    const page = bm.getPage();
    await page.setContent(LAYOUT);
    expect(await getCleanText(page)).toBe(LAYOUT_TEXT);
  });

  test('getCleanTextWithStripping breaks lines the same way', async () => {
    const page = bm.getPage();
    await page.setContent(LAYOUT);
    await markHiddenElements(page);
    expect(await getCleanTextWithStripping(page)).toBe(LAYOUT_TEXT);
    await cleanupHiddenMarkers(page);
  });

  test('script, style, noscript and svg text stay out, and so do marked hidden elements', async () => {
    const page = bm.getPage();
    await page.setContent(NOISE);
    // Plain `text` does not run the hidden-element pass, so the opacity:0 block stays.
    expect(await getCleanText(page)).toBe('visible words\nhidden injection words');

    await markHiddenElements(page);
    const stripped = await getCleanTextWithStripping(page);
    expect(stripped).toBe('visible words');
    await cleanupHiddenMarkers(page);
  });

  test('the page is left exactly as it was', async () => {
    const page = bm.getPage();
    await page.setContent(NOISE + LAYOUT);
    await markHiddenElements(page);
    // Elements without a style attribute must not gain one; elements with one
    // keep the same declarations (the browser may re-serialize their text).
    const snapshot = () => page.evaluate(() => ({
      styles: Array.from(document.body.querySelectorAll<HTMLElement>('*'))
        .map((el) => `${el.tagName}|${el.getAttribute('style') === null ? 'none' : el.style.cssText}`),
      text: document.body.textContent,
    }));
    const before = await snapshot();
    await getCleanText(page);
    await getCleanTextWithStripping(page);
    expect(await snapshot()).toEqual(before);
    expect(before.styles).toContain('svg|display: inline;');
    expect(before.styles).toContain('SCRIPT|none');
    await cleanupHiddenMarkers(page);
  });
});
