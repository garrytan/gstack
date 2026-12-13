import type { Page, Frame } from 'playwright';
import { stripLoneSurrogates } from './sanitize';

export const DEFAULT_TEXT_EXCLUDE_SELECTOR = 'script, style, noscript, svg';

/**
 * Extract visible page text while preserving rendered layout line breaks
 * (<br>, block boundaries, list items, table rows and tab-separated cells).
 *
 * Reads live rendered layout without mutating the DOM or inline styles:
 * - Fast path: when no rendered excluded element exists under `document.body`,
 *   reads `document.body.innerText` directly.
 * - Filtered path: walks only the ancestor spine above rendered excluded nodes,
 *   delegating unexcluded subtrees to native `HTMLElement.innerText` and
 *   joining siblings according to their computed CSS layout (`display`,
 *   `visibility`, `content-visibility`, `white-space`, `text-transform`, and
 *   closed `<details>`).
 *
 * Because extraction is strictly read-only, it never fires custom-element
 * `style` observers, never triggers CSS `:has([style])` rules, never rewrites
 * inline `style` attributes, and never shifts viewport scroll position.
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

    // When body is not rendered (body/html display:none, content-visibility:hidden,
    // or inside a hidden iframe), innerText falls back to textContent and ignores
    // CSS hiding on descendants. Nothing in an unrendered body is visible.
    const html = document.documentElement;
    if (!html || html.getClientRects().length === 0) return '';
    for (let cur: Element | null = body; cur; cur = cur.parentElement) {
      const curStyle = window.getComputedStyle(cur);
      if (curStyle.display === 'none' || curStyle.contentVisibility === 'hidden') {
        return '';
      }
    }

    const matchedNodes = Array.from(body.querySelectorAll(selector));
    const excludedSet = new Set<Node>(matchedNodes);
    const hasExcludedDescendant = new Set<Node>();

    for (const node of matchedNodes) {
      const cs = window.getComputedStyle(node);
      if (cs.display === 'none' || cs.contentVisibility === 'hidden') continue;
      let parent = node.parentNode;
      while (parent) {
        if (hasExcludedDescendant.has(parent)) break;
        hasExcludedDescendant.add(parent);
        if (parent === body) break;
        parent = parent.parentNode;
      }
    }

    // Fast path: no rendered excluded elements exist in body.
    if (!hasExcludedDescendant.has(body)) {
      return normalize(body.innerText ?? '');
    }

    const HTML_NS = 'http://www.w3.org/1999/xhtml';
    const BLOCK_DISPLAYS = new Set([
      'block',
      'list-item',
      'flex',
      'grid',
      'table',
      'table-row',
      'table-row-group',
      'table-header-group',
      'table-footer-group',
      'table-caption',
      'flow-root',
    ]);
    const NON_RENDERED_CHILDREN_TAGS = new Set([
      'TEXTAREA',
      'IFRAME',
      'CANVAS',
      'VIDEO',
      'AUDIO',
      'OBJECT',
      'EMBED',
      'TEMPLATE',
    ]);

    type Piece = { text: string; kind: 'inline' | 'block' | 'cell' | 'br'; pre?: boolean };

    const isHtmlTag = (el: Element, tag: string): boolean =>
      el.namespaceURI === HTML_NS && el.tagName === tag;

    const transformText = (text: string, style: CSSStyleDeclaration): string => {
      let out = text;
      const ws = style.whiteSpace;
      if (ws === 'pre' || ws === 'pre-wrap' || ws === 'break-spaces') {
        // preserve spaces and newlines
      } else if (ws === 'pre-line') {
        out = out.replace(/[ \t\f\r]+/g, ' ');
      } else {
        out = out.replace(/[ \t\n\r\f]+/g, ' ');
      }
      const tt = style.textTransform;
      if (tt === 'uppercase') out = out.toUpperCase();
      else if (tt === 'lowercase') out = out.toLowerCase();
      else if (tt === 'capitalize') out = out.replace(/(^|\s)\S/g, m => m.toUpperCase());
      return out;
    };

    const appendPieces = (parent: Element, pieces: Piece[]): void => {
      const parentStyle = window.getComputedStyle(parent);
      if (parentStyle.display === 'none' || parentStyle.contentVisibility === 'hidden') return;
      if (parent.namespaceURI === HTML_NS && NON_RENDERED_CHILDREN_TAGS.has(parent.tagName)) return;

      const isClosedDetails = isHtmlTag(parent, 'DETAILS') && !parent.hasAttribute('open');
      const firstSummary = isClosedDetails
        ? Array.from(parent.children).find(c => isHtmlTag(c, 'SUMMARY')) ?? null
        : null;
      const parentPre =
        parentStyle.whiteSpace === 'pre' ||
        parentStyle.whiteSpace === 'pre-wrap' ||
        parentStyle.whiteSpace === 'break-spaces';

      for (const child of Array.from(parent.childNodes)) {
        if (child.nodeType === Node.TEXT_NODE) {
          if (isClosedDetails) continue;
          if (parentStyle.visibility !== 'visible') continue;
          const text = transformText(child.nodeValue ?? '', parentStyle);
          if (text) pieces.push({ text, kind: 'inline', pre: parentPre });
          continue;
        }
        if (child.nodeType !== Node.ELEMENT_NODE) continue;
        const el = child as Element;
        if (excludedSet.has(el)) continue;
        if (isClosedDetails && el !== firstSummary) continue;

        const cs = window.getComputedStyle(el);
        if (cs.display === 'none' || cs.contentVisibility === 'hidden') continue;

        if (isHtmlTag(el, 'BR')) {
          pieces.push({ text: '\n', kind: 'br' });
          continue;
        }
        if (el.namespaceURI === HTML_NS && NON_RENDERED_CHILDREN_TAGS.has(el.tagName)) continue;

        // CSS display: contents replaces the element with its children in the
        // formatting tree, so flatten child pieces directly into the parent.
        if (cs.display === 'contents') {
          appendPieces(el, pieces);
          continue;
        }

        const isBlock = BLOCK_DISPLAYS.has(cs.display);
        const isCell = cs.display === 'table-cell';

        let childText: string;
        if (hasExcludedDescendant.has(el)) {
          childText = renderElement(el);
        } else if (
          'innerText' in el &&
          typeof (el as HTMLElement).innerText === 'string' &&
          el.getClientRects().length > 0
        ) {
          childText = (el as HTMLElement).innerText ?? '';
        } else {
          childText = renderElement(el);
        }

        if (isCell) {
          pieces.push({ text: childText.replace(/^\n+|\n+$/g, ''), kind: 'cell' });
          continue;
        }
        if (!childText) continue;
        pieces.push({ text: childText, kind: isBlock ? 'block' : 'inline', pre: parentPre });
      }
    };

    const renderElement = (el: Element): string => {
      const pieces: Piece[] = [];
      appendPieces(el, pieces);
      let out = '';
      let prevKind: 'none' | 'inline' | 'block' | 'cell' | 'br' = 'none';
      for (const piece of pieces) {
        if (piece.kind === 'br') {
          out += '\n';
          prevKind = 'br';
          continue;
        }
        if (piece.kind === 'cell') {
          if (prevKind === 'cell') out += '\t';
          else if (prevKind !== 'none' && prevKind !== 'br' && !out.endsWith('\n')) out += '\n';
          out += piece.text;
          prevKind = 'cell';
          continue;
        }
        if (piece.kind === 'block') {
          if (out.length > 0 && !out.endsWith('\n')) out += '\n';
          out += piece.text;
          if (!out.endsWith('\n')) out += '\n';
          prevKind = 'block';
          continue;
        }
        if (prevKind === 'cell') out += '\n';
        let chunk = piece.text;
        if (!piece.pre && out.endsWith(' ') && chunk.startsWith(' ')) {
          chunk = chunk.slice(1);
        }
        out += chunk;
        prevKind = 'inline';
      }
      return out;
    };

    return normalize(renderElement(body));
  }, excludeSelector);

  return stripLoneSurrogates(raw);
}
