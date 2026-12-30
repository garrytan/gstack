import type { Page, Frame, ElementHandle } from 'playwright';
import { stripLoneSurrogates } from './sanitize';

export const DEFAULT_TEXT_EXCLUDE_SELECTOR = 'script, style, noscript, svg';

/**
 * Extract visible page text while preserving rendered layout line breaks
 * (<br>, block boundaries, list items, table rows and tab-separated cells).
 *
 * Reads live rendered layout without mutating the DOM or inline styles:
 * - Fast path: when no rendered excluded element that can emit text exists
 *   under `document.body`, reads `document.body.innerText` directly.
 * - Filtered path: iteratively walks only the ancestor spine above rendered
 *   excluded nodes, delegating unexcluded subtrees to native
 *   `HTMLElement.innerText` and joining siblings according to computed CSS
 *   layout (`display`, `visibility`, `content-visibility`, `white-space`,
 *   `text-transform`, `lang`, `<object>` fallback, and closed `<details>`).
 *
 * Strictly read-only: never fires custom-element `style` observers, never
 * triggers CSS `:has([style])` rules, never rewrites inline `style`
 * attributes, and never shifts viewport scroll position.
 *
 * With `scope`, an element of `page`, it reads that element instead of the body.
 * An element that isn't rendered has no visible text, so it gives ''.
 */
export async function extractCleanText(
  page: Page | Frame,
  excludeSelector: string = DEFAULT_TEXT_EXCLUDE_SELECTOR,
  scope?: ElementHandle<Element>,
): Promise<string> {
  const raw = await page.evaluate(({ selector, scope }) => {
    const body = (scope ?? document.body) as HTMLElement | null;
    if (!body) return '';
    if (!body.isConnected) throw new Error('The element left the page while it was being read. Try again.');

    // Read from the prototype: on a form, an input named "parentElement" hides the form's own.
    const parentElement = Object.getOwnPropertyDescriptor(Node.prototype, 'parentElement')!.get!;
    const parentOf = (el: Element): Element | null => parentElement.call(el);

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
    for (let cur: Element | null = body; cur; cur = parentOf(cur)) {
      const curStyle = window.getComputedStyle(cur);
      if (curStyle.display === 'none' || curStyle.contentVisibility === 'hidden') {
        return '';
      }
    }
    if (scope) {
      // An <option> or a `display: contents` element has no box of its own; the one around it decides.
      let box: Element | null = scope instanceof HTMLOptionElement ? scope.closest('select') ?? scope : scope;
      while (box && window.getComputedStyle(box).display === 'contents') box = box.assignedSlot ?? parentOf(box);
      if (box && !box.checkVisibility()) return '';
    }

    const HTML_NS = 'http://www.w3.org/1999/xhtml';
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const XML_NS = 'http://www.w3.org/XML/1998/namespace';

    const matchedNodes = Array.from(body.querySelectorAll(selector));
    const excludedSet = new Set<Node>(matchedNodes);
    const hasExcludedDescendant = new Set<Node>();

    for (const node of matchedNodes) {
      const cs = window.getComputedStyle(node);
      if (cs.display === 'none' || cs.contentVisibility === 'hidden') continue;
      // Icon/path-only SVGs with no text emit zero characters in native innerText,
      // so they do not need to force the filtered walk.
      if (node.namespaceURI === SVG_NS && (node.textContent ?? '').trim().length === 0) {
        continue;
      }
      let parent = node.parentNode;
      while (parent) {
        if (hasExcludedDescendant.has(parent)) break;
        hasExcludedDescendant.add(parent);
        if (parent === body) break;
        parent = parent.parentNode;
      }
    }

    // Fast path: no text-bearing rendered excluded elements exist in body.
    // An SVG element has no innerText, so it takes the walk below.
    if (!hasExcludedDescendant.has(body) && typeof body.innerText === 'string') {
      return normalize(body.innerText);
    }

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
    const FLEX_GRID_DISPLAYS = new Set(['flex', 'inline-flex', 'grid', 'inline-grid']);
    const TABLE_INTERIOR_DISPLAYS = new Set([
      'table',
      'inline-table',
      'table-row-group',
      'table-header-group',
      'table-footer-group',
      'table-row',
      'table-column-group',
      'table-column',
    ]);
    const NON_RENDERED_CHILDREN_TAGS = new Set([
      'TEXTAREA',
      'IFRAME',
      'CANVAS',
      'VIDEO',
      'AUDIO',
      'EMBED',
      'TEMPLATE',
    ]);

    type TextToken = { kind: 'text'; text: string; pre: boolean; tt: string; lang: string };
    type Token = TextToken | { kind: 'break' } | { kind: 'tab' };
    type RowState = { lastCellEnd: number };

    const isHtmlTag = (el: Element, tag: string): boolean =>
      el.namespaceURI === HTML_NS && el.tagName === tag;

    const isPreSpace = (ws: string): boolean =>
      ws === 'pre' || ws === 'pre-wrap' || ws === 'break-spaces';

    const normalizeWs = (text: string, ws: string): string => {
      if (isPreSpace(ws)) return text;
      if (ws === 'pre-line') return text.replace(/[ \t\f\r]+/g, ' ');
      return text.replace(/[ \t\n\r\f]+/g, ' ');
    };

    const getLang = (el: Element): string => {
      for (let cur: Element | null = el; cur; cur = parentOf(cur)) {
        const lang = cur.getAttribute('lang') || cur.getAttributeNS(XML_NS, 'lang');
        if (lang && lang.trim()) return lang.trim();
      }
      return '';
    };

    const toUpper = (s: string, lang: string): string => {
      if (!lang) return s.toUpperCase();
      try {
        return s.toLocaleUpperCase(lang);
      } catch {
        return s.toUpperCase();
      }
    };

    const toLower = (s: string, lang: string): string => {
      if (!lang) return s.toLowerCase();
      try {
        return s.toLocaleLowerCase(lang);
      } catch {
        return s.toLowerCase();
      }
    };

    const containsBlockOrBreak = (root: Element): boolean => {
      if (root.children.length === 0) return false;
      const q: Element[] = Array.from(root.children);
      while (q.length > 0) {
        const d = q.pop()!;
        const dcs = window.getComputedStyle(d);
        if (dcs.display === 'none' || dcs.contentVisibility === 'hidden') continue;
        if (
          BLOCK_DISPLAYS.has(dcs.display) ||
          FLEX_GRID_DISPLAYS.has(dcs.display) ||
          dcs.display === 'table-cell' ||
          isHtmlTag(d, 'P') ||
          (isHtmlTag(d, 'BR') && dcs.visibility === 'visible')
        ) {
          return true;
        }
        if (excludedSet.has(d)) continue;
        if (d.namespaceURI === HTML_NS && NON_RENDERED_CHILDREN_TAGS.has(d.tagName)) continue;
        for (let i = d.children.length - 1; i >= 0; i--) q.push(d.children[i]);
      }
      return false;
    };

    const flushInlineRun = (run: TextToken[], outParts: string[]): void => {
      if (run.length === 0) return;

      const normTexts: string[] = [];
      let prevEndedWithSpace = false;
      for (const item of run) {
        let s = item.text;
        if (!item.pre && prevEndedWithSpace && s.startsWith(' ')) {
          s = s.slice(1);
        }
        if (s.length > 0) {
          prevEndedWithSpace = !item.pre && s.endsWith(' ');
        }
        normTexts.push(s);
      }

      let wordStarts: Set<number> | null = null;
      const capItem = run.find(item => item.tt === 'capitalize');
      if (capItem) {
        const joined = normTexts.join('');
        wordStarts = new Set<number>();
        let seg: Intl.Segmenter;
        try {
          seg = new Intl.Segmenter(capItem.lang || undefined, { granularity: 'word' });
        } catch {
          seg = new Intl.Segmenter(undefined, { granularity: 'word' });
        }
        for (const part of seg.segment(joined)) {
          if (part.isWordLike) wordStarts.add(part.index);
        }
      }

      let offset = 0;
      for (let i = 0; i < run.length; i++) {
        const item = run[i];
        const s = normTexts[i];
        if (item.tt === 'uppercase') {
          outParts.push(toUpper(s, item.lang));
        } else if (item.tt === 'lowercase') {
          outParts.push(toLower(s, item.lang));
        } else if (item.tt === 'capitalize' && wordStarts) {
          let cap = '';
          for (let idx = 0; idx < s.length; ) {
            const cp = s.codePointAt(idx)!;
            const ch = String.fromCodePoint(cp);
            cap += wordStarts.has(offset + idx) ? toUpper(ch, item.lang) : ch;
            idx += ch.length;
          }
          outParts.push(cap);
        } else {
          outParts.push(s);
        }
        offset += s.length;
      }

      run.length = 0;
    };

    type StackItem =
      | {
          kind: 'children';
          el: Element;
          parentDisplay: string;
          rowState: RowState | null;
          insideCap: boolean;
        }
      | {
          kind: 'node';
          node: ChildNode;
          parentStyle: CSSStyleDeclaration;
          parentDisplay: string;
          parentLang: string;
          parentPre: boolean;
          isClosedDetails: boolean;
          firstSummary: Element | null;
          rowState: RowState | null;
          insideCap: boolean;
        }
      | { kind: 'break' }
      | { kind: 'cell-end'; start: number; visible: boolean; rowState: RowState | null };

    const tokens: Token[] = [];
    const stack: StackItem[] = [
      { kind: 'children', el: body, parentDisplay: 'block', rowState: { lastCellEnd: -1 }, insideCap: false },
    ];

    const isBlankToken = (t: Token): boolean =>
      t.kind === 'break' || (t.kind === 'text' && !t.pre && t.text.trim().length === 0);

    const isWsTextToken = (t: Token): boolean =>
      t.kind === 'text' && !t.pre && t.text.trim().length === 0;

    while (stack.length > 0) {
      const item = stack.pop()!;

      if (item.kind === 'break') {
        tokens.push({ kind: 'break' });
        continue;
      }

      if (item.kind === 'cell-end') {
        // Trim outer block breaks and whitespace-only padding inside the cell so
        // adjacent cells stay tab-separated on the same row.
        while (tokens.length > item.start && isBlankToken(tokens[tokens.length - 1])) {
          tokens.pop();
        }
        let firstNonBlank = item.start;
        while (firstNonBlank < tokens.length && isBlankToken(tokens[firstNonBlank])) {
          firstNonBlank++;
        }
        if (firstNonBlank > item.start) {
          tokens.splice(item.start, firstNonBlank - item.start);
        }
        const hasContent = tokens.length > item.start;
        if (item.visible || hasContent) {
          let insertAt = item.start;
          if (item.rowState && item.rowState.lastCellEnd >= 0) {
            let onlyWsBetween = true;
            for (let k = item.rowState.lastCellEnd; k < item.start; k++) {
              if (!isWsTextToken(tokens[k])) {
                onlyWsBetween = false;
                break;
              }
            }
            if (onlyWsBetween) {
              if (item.start > item.rowState.lastCellEnd) {
                tokens.splice(item.rowState.lastCellEnd, item.start - item.rowState.lastCellEnd);
                insertAt = item.rowState.lastCellEnd;
              }
              tokens.splice(insertAt, 0, { kind: 'tab' });
            }
          }
          if (item.rowState) item.rowState.lastCellEnd = tokens.length;
        }
        continue;
      }

      if (item.kind === 'children') {
        const el = item.el;
        const ps = window.getComputedStyle(el);
        if (ps.display === 'none' || ps.contentVisibility === 'hidden') continue;
        if (el.namespaceURI === HTML_NS && NON_RENDERED_CHILDREN_TAGS.has(el.tagName)) continue;

        const isClosedDetails = isHtmlTag(el, 'DETAILS') && !el.hasAttribute('open');
        const firstSummary = isClosedDetails
          ? Array.from(el.children).find(c => isHtmlTag(c, 'SUMMARY')) ?? null
          : null;
        const effectiveDisplay = ps.display === 'contents' ? item.parentDisplay : ps.display;
        const nextRowState =
          ps.display === 'contents' ? item.rowState : { lastCellEnd: -1 };
        const nextInsideCap = item.insideCap || ps.textTransform === 'capitalize';
        const parentLang = getLang(el);
        const parentPre = isPreSpace(ps.whiteSpace);

        const kids = el.childNodes;
        for (let i = kids.length - 1; i >= 0; i--) {
          stack.push({
            kind: 'node',
            node: kids[i],
            parentStyle: ps,
            parentDisplay: effectiveDisplay,
            parentLang,
            parentPre,
            isClosedDetails,
            firstSummary,
            rowState: nextRowState,
            insideCap: nextInsideCap,
          });
        }
        continue;
      }

      const {
        node,
        parentStyle,
        parentDisplay,
        parentLang,
        parentPre,
        isClosedDetails,
        firstSummary,
        rowState,
        insideCap,
      } = item;

      const isFlexGrid = FLEX_GRID_DISPLAYS.has(parentDisplay);
      const isTableInterior = TABLE_INTERIOR_DISPLAYS.has(parentDisplay);

      if (node.nodeType === Node.TEXT_NODE) {
        if (isClosedDetails) continue;
        if (parentStyle.visibility !== 'visible') continue;
        const rawText = node.nodeValue ?? '';
        // Formatting whitespace between table cells/rows or flex/grid items
        // generates no layout box in CSS.
        if ((isTableInterior || isFlexGrid) && !/\S/.test(rawText)) continue;
        const norm = normalizeWs(rawText, parentStyle.whiteSpace);
        if (!norm) continue;
        if (isFlexGrid) tokens.push({ kind: 'break' });
        tokens.push({
          kind: 'text',
          text: norm,
          pre: parentPre,
          tt: parentStyle.textTransform,
          lang: parentLang,
        });
        if (isFlexGrid) tokens.push({ kind: 'break' });
        continue;
      }

      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const el = node as Element;
      if (isClosedDetails && el !== firstSummary) continue;

      const cs = window.getComputedStyle(el);
      if (cs.display === 'none' || cs.contentVisibility === 'hidden') continue;
      if (
        cs.visibility === 'collapse' &&
        (TABLE_INTERIOR_DISPLAYS.has(cs.display) || cs.display === 'table-cell')
      ) {
        continue;
      }

      if (excludedSet.has(el)) {
        // Drop excluded text, but keep rendered block/flex/grid separation.
        if (BLOCK_DISPLAYS.has(cs.display) || isFlexGrid || isHtmlTag(el, 'P')) {
          tokens.push({ kind: 'break' });
        }
        continue;
      }

      if (isHtmlTag(el, 'BR')) {
        if (cs.visibility === 'visible') {
          tokens.push({ kind: 'break' });
        }
        continue;
      }
      if (el.namespaceURI === HTML_NS && NON_RENDERED_CHILDREN_TAGS.has(el.tagName)) continue;

      // <object> renders fallback children only when it did not load embedded content.
      if (isHtmlTag(el, 'OBJECT') && ((el as HTMLElement).innerText ?? '') === '') {
        continue;
      }

      if (cs.display === 'contents') {
        stack.push({
          kind: 'children',
          el,
          parentDisplay,
          rowState,
          insideCap,
        });
        continue;
      }

      const isCell = cs.display === 'table-cell';
      const isFlexGridEl = FLEX_GRID_DISPLAYS.has(cs.display);
      const isBlock = BLOCK_DISPLAYS.has(cs.display) || isFlexGrid || isHtmlTag(el, 'P');
      const childInsideCap = insideCap || cs.textTransform === 'capitalize';

      if (isCell) {
        const start = tokens.length;
        stack.push({
          kind: 'cell-end',
          start,
          visible: cs.visibility === 'visible',
          rowState,
        });
        if (
          !hasExcludedDescendant.has(el) &&
          !childInsideCap &&
          'innerText' in el &&
          typeof (el as HTMLElement).innerText === 'string' &&
          el.getClientRects().length > 0
        ) {
          const text = ((el as HTMLElement).innerText ?? '').replace(/^\n+|\n+$/g, '');
          if (text) {
            tokens.push({ kind: 'text', text, pre: isPreSpace(cs.whiteSpace), tt: 'none', lang: '' });
          }
        } else {
          stack.push({
            kind: 'children',
            el,
            parentDisplay: cs.display,
            rowState: null,
            insideCap: childInsideCap,
          });
        }
        continue;
      }

      const mustWalk =
        hasExcludedDescendant.has(el) ||
        childInsideCap ||
        isFlexGridEl ||
        (!isBlock && containsBlockOrBreak(el)) ||
        !('innerText' in el) ||
        typeof (el as HTMLElement).innerText !== 'string' ||
        el.getClientRects().length === 0;

      if (mustWalk) {
        if (isBlock) {
          tokens.push({ kind: 'break' });
          stack.push({ kind: 'break' });
        }
        stack.push({
          kind: 'children',
          el,
          parentDisplay: cs.display,
          rowState: { lastCellEnd: -1 },
          insideCap: childInsideCap,
        });
        continue;
      }

      const childText = (el as HTMLElement).innerText ?? '';
      if (!childText) continue;
      if (isBlock) tokens.push({ kind: 'break' });
      tokens.push({
        kind: 'text',
        text: childText,
        pre: isPreSpace(cs.whiteSpace),
        tt: 'none',
        lang: '',
      });
      if (isBlock) tokens.push({ kind: 'break' });
    }

    const outParts: string[] = [];
    const run: TextToken[] = [];
    let pendingBreak = false;

    for (const tok of tokens) {
      if (tok.kind === 'break') {
        flushInlineRun(run, outParts);
        if (outParts.length > 0) pendingBreak = true;
        continue;
      }
      if (tok.kind === 'tab') {
        flushInlineRun(run, outParts);
        if (pendingBreak) {
          outParts.push('\n');
          pendingBreak = false;
        }
        outParts.push('\t');
        continue;
      }
      if (pendingBreak) {
        outParts.push('\n');
        pendingBreak = false;
      }
      run.push(tok);
    }
    flushInlineRun(run, outParts);

    return normalize(outParts.join(''));
  }, { selector: excludeSelector, scope });

  return stripLoneSurrogates(raw);
}
