import type { Page, Frame } from 'playwright';
import { stripLoneSurrogates } from './sanitize';

export const DEFAULT_TEXT_EXCLUDE_SELECTOR = 'script, style, noscript, svg';

/**
 * Extract visible page text while preserving rendered layout line breaks
 * (<br>, block boundaries, list items, table rows and tab-separated cells).
 *
 * Reads live `document.body.innerText` rather than a detached clone (which
 * has no layout boxes and degrades `innerText` to `textContent`). Matching
 * excluded elements are hidden in place via CSSOM `display: none !important`
 * (safe under strict `style-src` CSP) and restored in a `finally` block
 * alongside viewport scroll position.
 */
export async function extractCleanText(
  page: Page | Frame,
  excludeSelector: string = DEFAULT_TEXT_EXCLUDE_SELECTOR,
): Promise<string> {
  const raw = await page.evaluate((selector: string) => {
    const body = document.body;
    if (!body) return '';

    // When body is not rendered (body/html display:none or inside a hidden
    // iframe), innerText falls back to textContent and ignores display:none on
    // descendants, which would leak script/style/svg and hidden-marked content.
    const html = document.documentElement;
    if (!html || html.getClientRects().length === 0) return '';
    for (let cur: Element | null = body; cur; cur = cur.parentElement) {
      if (window.getComputedStyle(cur).display === 'none') return '';
    }

    type StylableElement = Element & ElementCSSInlineStyle;
    type SavedStyle = {
      el: StylableElement;
      hadStyle: boolean;
      prevDisplay: string;
      prevPriority: string;
    };

    const hidden: SavedStyle[] = [];
    for (const node of body.querySelectorAll(selector)) {
      if (window.getComputedStyle(node).display === 'none') continue;
      if (!('style' in node) || !(node as StylableElement).style) continue;
      const el = node as StylableElement;
      hidden.push({
        el,
        hadStyle: el.hasAttribute('style') || el.style.length > 0,
        prevDisplay: el.style.getPropertyValue('display'),
        prevPriority: el.style.getPropertyPriority('display'),
      });
    }

    const scrollX = hidden.length > 0 ? window.scrollX : 0;
    const scrollY = hidden.length > 0 ? window.scrollY : 0;

    let mutatedCount = 0;
    try {
      for (const entry of hidden) {
        entry.el.style.setProperty('display', 'none', 'important');
        mutatedCount++;
      }
      return (body.innerText ?? '')
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0)
        .join('\n');
    } finally {
      for (let i = mutatedCount - 1; i >= 0; i--) {
        const { el, hadStyle, prevDisplay, prevPriority } = hidden[i];
        if (!hadStyle) {
          el.style.removeProperty('display');
          // Chromium syncs the style attribute lazily after CSSOM writes; read
          // it first so removeAttribute clears the empty style="" attribute.
          el.getAttribute('style');
          el.removeAttribute('style');
        } else if (prevDisplay) {
          el.style.setProperty('display', prevDisplay, prevPriority);
        } else {
          el.style.removeProperty('display');
        }
      }
      if (mutatedCount > 0 && (window.scrollX !== scrollX || window.scrollY !== scrollY)) {
        window.scrollTo({ left: scrollX, top: scrollY, behavior: 'instant' });
      }
    }
  }, excludeSelector);

  return stripLoneSurrogates(raw);
}
