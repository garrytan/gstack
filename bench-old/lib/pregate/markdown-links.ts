/**
 * pregate/markdown-links — zero-dependency Markdown and HTML link extraction
 * and target resolution for removed-test selection (#3538).
 *
 * Uses Bun's built-in CommonMark engine (`Bun.markdown`) and HTML5 tokenizer
 * (`HTMLRewriter`), keeping every CLI entrypoint in copied Windows runtime
 * roots (which ship bin/, lib/, crew/lib/, scripts/ without node_modules) and
 * isolated git-archive test-impact runners strictly free of npm dependencies.
 */
import * as path from 'node:path';
import { stripDocLinkLineSuffix } from '../doc-links';

const REF_LABEL = /\[((?:\\.|[^\[\]\\\r\n]|\r?\n(?![ \t]*\r?\n)){1,999})\]:/g;
const HTML_ENTITY = /&(?:#[xX][0-9a-fA-F]+|#\d+|[A-Za-z][A-Za-z0-9]{1,31});/g;
const MD_ESCAPE_OR_ENTITY = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])|&(?:#[xX][0-9a-fA-F]+|#\d+|[A-Za-z][A-Za-z0-9]{1,31});/g;
const SPECIAL_LINK_TOKEN = /%[0-9a-f]{2}|\\[!-/:-@[-\x60{-~]|&(?:#x[0-9a-f]+|#\d+|[a-z][a-z0-9]{1,31});/i;
const LINK_SITE_OPENER = /\]\(|\]:|\b(?:href|src)\s*=/gi;
const PROBE_MARKER = 'gstackrefprobe7f3a';

const ENTITY_CACHE = new Map<string, string>();

function isWs(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

/** Decode an HTML5 decimal or hexadecimal numeric character reference (arbitrary leading zeros, safe Unicode bounds). */
function decodeNumericEntity(token: string): string {
  const isHex = token[2] === 'x' || token[2] === 'X';
  const digits = token.slice(isHex ? 3 : 2, -1).replace(/^0+/, '') || '0';
  if (digits.length > (isHex ? 6 : 7)) return '\uFFFD';
  const cp = parseInt(digits, isHex ? 16 : 10);
  if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return '\uFFFD';
  return String.fromCodePoint(cp);
}

/** Decode any WHATWG HTML5 named or numeric character reference via Bun's built-in CommonMark entity table. */
function decodeHtml5Entity(token: string): string {
  if (token[1] === '#') return decodeNumericEntity(token);
  const cached = ENTITY_CACHE.get(token);
  if (cached !== undefined) return cached;
  const html = Bun.markdown.html(`x${token}x`);
  const m = /^<p>x([\s\S]*)x<\/p>\n?$/.exec(html);
  let out = token;
  if (m) {
    const inner = m[1]!;
    if (inner === '&amp;') out = '&';
    else if (inner === '&lt;') out = '<';
    else if (inner === '&gt;') out = '>';
    else if (inner === '&quot;') out = '"';
    else if (inner.startsWith('&amp;')) out = `&${inner.slice(5)}`;
    else out = inner;
  }
  if (ENTITY_CACHE.size < 4096) ENTITY_CACHE.set(token, out);
  return out;
}

function decodeHtmlEntities(s: string): string {
  return s.includes('&') ? s.replace(HTML_ENTITY, decodeHtml5Entity) : s;
}

function unescapeMarkdownDestination(raw: string): string {
  if (!raw.includes('\\') && !raw.includes('&')) return raw;
  return raw.replace(MD_ESCAPE_OR_ENTITY, (m, esc) => (esc !== undefined ? esc : decodeHtml5Entity(m)));
}

/**
 * Extract raw link targets from rendered Markdown links, images, reference
 * definitions, and HTML tag `href`/`src` attributes, ignoring fenced/indented
 * code blocks, code spans, HTML comments, `<script>`/`<style>` bodies, and
 * plain prose. Runs on Bun's built-in CommonMark and HTML5 engines with zero
 * third-party dependencies.
 */
export function extractMarkdownLinkTargets(text: string): string[] {
  const targets = new Set<string>();

  const html = Bun.markdown.html(text);
  if (html.includes('<')) {
    new HTMLRewriter()
      .on('[href]', { element(el) { const v = el.getAttribute('href'); if (v) targets.add(decodeHtmlEntities(v)); } })
      .on('[src]', { element(el) { const v = el.getAttribute('src'); if (v) targets.add(decodeHtmlEntities(v)); } })
      .transform(html);
  }

  // Also resolve unused CommonMark reference link definitions (e.g. `> [bq]: ../test/bq.test.js`
  // or multiline `[integration\n tests]: ...`) in a separate render pass so candidate labels
  // from fenced code never reach HTMLRewriter.
  const labels = new Set<string>();
  for (const m of text.matchAll(REF_LABEL)) labels.add(m[1]!.replace(/\r?\n(?:[ \t]*>[ \t]?)+/g, '\n'));
  if (labels.size) {
    const probe = [...labels].map(l => `[${PROBE_MARKER}][${l}]`).join('\n\n') + '\n\n';
    Bun.markdown.render(probe + text, {
      link: (children, { href }) => {
        if (children === PROBE_MARKER && href) targets.add(unescapeMarkdownDestination(href));
        return '';
      },
      code: () => '',
      codespan: () => '',
    });
  }

  return [...targets];
}

/**
 * Fast, non-greedy O(N) pre-filter: true if any link opener (`](`, `]:`, `href=`, `src=`)
 * has a percent-encoded, backslash-escaped, or HTML-entity token on its destination line.
 * Every destination line is inspected at most once.
 */
export function hasSpecialLinkSite(text: string): boolean {
  LINK_SITE_OPENER.lastIndex = 0;
  let checkedUntil = -1;
  let m: RegExpExecArray | null;
  while ((m = LINK_SITE_OPENER.exec(text)) !== null) {
    let p = m.index + m[0].length;
    while (p < text.length) {
      const ch = text[p]!;
      if (isWs(ch) || ch === '"' || ch === "'" || ch === '>') { p++; continue; }
      break;
    }
    if (p >= text.length || p < checkedUntil) continue;
    const nl = text.indexOf('\n', p);
    const eol = nl === -1 ? text.length : nl;
    if (SPECIAL_LINK_TOKEN.test(text.slice(p, eol))) return true;
    checkedUntil = eol;
  }
  return false;
}

/** Resolve a link target in `doc` against the doc's directory (or repo root for a leading `/`), rejecting URLs and paths escaping the repository. */
export function resolveMarkdownTarget(doc: string, rawTarget: string): string | null {
  const trimmed = rawTarget.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('?') || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(trimmed)) return null;
  const stripped = trimmed.split(/[?#]/, 1)[0]!;
  if (!stripped) return null;
  let decoded = stripped;
  try { decoded = decodeURIComponent(stripped); } catch { /* keep as written */ }
  if (
    decoded.includes('\0')
    || decoded.includes('\\')
    || decoded.endsWith('/')
    || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(decoded)
    || (!stripped.startsWith('/') && decoded.startsWith('/'))
  ) return null;
  const rootRelative = stripped.startsWith('/');
  const withoutLine = stripDocLinkLineSuffix(decoded);
  const rel = rootRelative ? withoutLine.slice(1) : withoutLine;
  if (!rel) return null;
  const stack = rootRelative ? [] : path.posix.dirname(doc).split('/').filter(s => s && s !== '.');
  for (const seg of rel.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (!stack.length) return null;
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return stack.length ? stack.join('/') : null;
}
