import type { Page, Frame } from 'playwright';
import { stripLoneSurrogates } from './sanitize';

export const DEFAULT_TEXT_EXCLUDE_SELECTOR = 'script, style, noscript, svg';

/**
 * Extract visible page text while preserving rendered layout line breaks
 * (<br>, block boundaries, list items, table rows and tab-separated cells).
 *
 * Reads live `document.body.innerText` rather than a detached clone (which
 * has no layout boxes and degrades `innerText` to `textContent`). Matching
 * excluded elements are hidden in place via CSSOM `transition: none !important`
 * and `display: none !important` (safe under strict `style-src` CSP) and
 * restored in a `finally` block alongside exact raw `style` attributes and
 * viewport scroll position. If any excluded element refuses to hide (for
 * example via a custom element `style` observer or an unstylable
 * foreign-namespace node), falls back to a detached clone with the matched
 * nodes removed so hidden-element stripping cannot be bypassed.
 */
export async function extractCleanText(
  page: Page | Frame,
  excludeSelector: string = DEFAULT_TEXT_EXCLUDE_SELECTOR,
): Promise<string> {
  const raw = await page.evaluate((selector: string) => {
    const body = document.body;
    if (!body) return '';

    const normalize = (text: string): string =>
      text
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0)
        .join('\n');

    // When body is not rendered (body/html display:none or inside a hidden
    // iframe), innerText falls back to textContent and ignores display:none on
    // descendants, which would leak script/style/svg and hidden-marked content.
    const html = document.documentElement;
    if (!html || html.getClientRects().length === 0) return '';
    for (let cur: Element | null = body; cur; cur = cur.parentElement) {
      if (window.getComputedStyle(cur).display === 'none') return '';
    }

    type StylableElement = Element & ElementCSSInlineStyle;
    type SavedProp = {
      name: string;
      value: string;
      priority: string;
    };
    type SavedStyle = {
      el: StylableElement;
      rawStyleAttr: string | null;
      hadCssom: boolean;
      props: SavedProp[];
    };

    const OVERRIDDEN_PROPS = [
      'display',
      'transition-property',
      'transition-duration',
      'transition-timing-function',
      'transition-delay',
      'transition-behavior',
    ] as const;

    const matchedNodes = Array.from(body.querySelectorAll(selector));
    const excludedSet = new Set<Element>(matchedNodes);
    const hidden: SavedStyle[] = [];
    let hadUnstylableText = false;

    for (const node of matchedNodes) {
      if (window.getComputedStyle(node).display === 'none') continue;
      if (!('style' in node) || !(node as StylableElement).style) {
        if ((node.textContent ?? '').trim().length > 0) {
          hadUnstylableText = true;
        }
        continue;
      }
      const el = node as StylableElement;
      hidden.push({
        el,
        rawStyleAttr: el.getAttribute('style'),
        hadCssom: el.style.length > 0,
        props: OVERRIDDEN_PROPS.map(name => ({
          name,
          value: el.style.getPropertyValue(name),
          priority: el.style.getPropertyPriority(name),
        })),
      });
    }

    const cloneFallback = (): string => {
      const liveEls = body.querySelectorAll('*');
      const clone = body.cloneNode(true) as HTMLElement;
      const cloneEls = clone.querySelectorAll('*');
      for (let i = liveEls.length - 1; i >= 0; i--) {
        if (excludedSet.has(liveEls[i]) && cloneEls[i]) {
          cloneEls[i].remove();
        }
      }
      clone.querySelectorAll(selector).forEach(el => el.remove());
      return normalize(clone.innerText ?? '');
    };

    if (hadUnstylableText) {
      return cloneFallback();
    }

    const scrollX = hidden.length > 0 ? window.scrollX : 0;
    const scrollY = hidden.length > 0 ? window.scrollY : 0;

    let mutatedCount = 0;
    try {
      for (const entry of hidden) {
        // Suppress discrete display transitions (transition: display ... allow-discrete)
        // before setting display: none !important.
        entry.el.style.setProperty('transition', 'none', 'important');
        entry.el.style.setProperty('display', 'none', 'important');
        mutatedCount++;
      }

      // Verify every excluded element actually took display: none (catches
      // custom elements reverting style synchronously in attributeChangedCallback).
      for (const entry of hidden) {
        if (window.getComputedStyle(entry.el).display !== 'none') {
          return cloneFallback();
        }
      }

      return normalize(body.innerText ?? '');
    } finally {
      for (let i = mutatedCount - 1; i >= 0; i--) {
        const { el, rawStyleAttr, hadCssom, props } = hidden[i];
        for (const prop of props) {
          if (prop.value) {
            el.style.setProperty(prop.name, prop.value, prop.priority);
          } else {
            el.style.removeProperty(prop.name);
          }
        }
        if (rawStyleAttr === null && !hadCssom) {
          // Chromium syncs the style attribute lazily after CSSOM writes; read
          // it first so removeAttribute clears the empty style="" attribute.
          el.getAttribute('style');
          el.removeAttribute('style');
        } else if (rawStyleAttr !== null && el.getAttribute('style') !== rawStyleAttr) {
          // Restore exact original attribute text (preserves unrecognized
          // declarations and attributes ignored under strict style-src CSP).
          el.setAttribute('style', rawStyleAttr);
        }
      }
      if (mutatedCount > 0 && (window.scrollX !== scrollX || window.scrollY !== scrollY)) {
        window.scrollTo({ left: scrollX, top: scrollY, behavior: 'instant' });
      }
    }
  }, excludeSelector);

  return stripLoneSurrogates(raw);
}
