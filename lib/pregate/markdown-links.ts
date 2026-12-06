/**
 * pregate/markdown-links — zero-dependency, linear-time Markdown and HTML link
 * extraction and target resolution for removed-test selection (#3538).
 *
 * Kept strictly free of third-party npm imports so CLI entrypoints in copied
 * Windows runtime roots (which ship bin/, lib/, crew/lib/, scripts/ without
 * node_modules) and isolated git-archive test-impact runners always load.
 */
import * as path from 'node:path';
import { stripDocLinkLineSuffix } from '../doc-links';

/** WHATWG HTML5 named character references covering ASCII punctuation, whitespace, NBSP, and common dashes. */
const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ['Tab', '\t'], ['NewLine', '\n'],
  ['excl', '!'], ['quot', '"'], ['QUOT', '"'], ['num', '#'], ['dollar', '$'], ['percnt', '%'],
  ['amp', '&'], ['AMP', '&'], ['apos', "'"], ['lpar', '('], ['rpar', ')'],
  ['ast', '*'], ['midast', '*'], ['plus', '+'], ['comma', ','], ['period', '.'], ['sol', '/'],
  ['colon', ':'], ['semi', ';'], ['lt', '<'], ['LT', '<'], ['equals', '='], ['gt', '>'], ['GT', '>'],
  ['quest', '?'], ['commat', '@'], ['lsqb', '['], ['lbrack', '['], ['bsol', '\\'], ['rsqb', ']'], ['rbrack', ']'],
  ['Hat', '^'], ['lowbar', '_'], ['UnderBar', '_'], ['grave', '`'], ['DiacriticalGrave', '`'],
  ['lcub', '{'], ['lbrace', '{'], ['verbar', '|'], ['vert', '|'], ['VerticalLine', '|'], ['rcub', '}'], ['rbrace', '}'],
  ['nbsp', '\u00a0'], ['NonBreakingSpace', '\u00a0'],
  ['hyphen', '\u2010'], ['dash', '\u2010'], ['ndash', '\u2013'], ['mdash', '\u2014'],
]);

const CLOSE_RAW_TAG = {
  script: /<\/script[\t\n\f\r />]/gi,
  style: /<\/style[\t\n\f\r />]/gi,
} as const;

const SPECIAL_LINK_TOKEN = /%[0-9a-f]{2}|\\[!-/:-@[-\x60{-~]|&(?:#x[0-9a-f]{1,6}|#\d{1,7}|[a-z][a-z0-9]{1,31});/i;
const LINK_SITE_OPENER = /\]\(|\]:|\b(?:href|src)\s*=/gi;
const ATX_HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const THEMATIC_BREAK = /^ {0,3}(?:(\*)[ \t]*){3,}$|^ {0,3}(?:(-)[ \t]*){3,}$|^ {0,3}(?:(_)[ \t]*){3,}$/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const LIST_MARKER = /^( {0,3})([-+*]|\d{1,9}[.)])(?:([ \t]+)(.*)|$)/;
const BLOCK_RAW_START = /^ {0,3}<(script|style)(?=[\t />]|$)/i;

function isWs(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function isAsciiAlpha(ch: string | undefined): boolean {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isAsciiPunct(ch: string | undefined): boolean {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126);
}

function isTagNameChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45 || c === 46 || c === 58 || c === 95;
}

function isAttrNameStart(ch: string | undefined): boolean {
  return isAsciiAlpha(ch) || ch === '_' || ch === ':';
}

function decodeNumericEntity(hex: string | undefined, dec: string | undefined, fallback: string): string {
  const cp = hex !== undefined ? parseInt(hex, 16) : parseInt(dec!, 10);
  return cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff) ? String.fromCodePoint(cp) : fallback;
}

function decodeHtmlEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(?:#[xX]([0-9a-fA-F]{1,6})|#(\d{1,7})|([A-Za-z][A-Za-z0-9]{1,31}));/g, (m, hex, dec, name) =>
    hex !== undefined || dec !== undefined ? decodeNumericEntity(hex, dec, m) : (NAMED_ENTITIES.get(name) ?? m),
  );
}

function unescapeMarkdownDestination(raw: string): string {
  if (!raw.includes('\\') && !raw.includes('&')) return raw;
  return raw.replace(
    /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])|&(?:#[xX]([0-9a-fA-F]{1,6})|#(\d{1,7})|([A-Za-z][A-Za-z0-9]{1,31}));/g,
    (m, esc, hex, dec, name) => {
      if (esc !== undefined) return esc;
      if (hex !== undefined || dec !== undefined) return decodeNumericEntity(hex, dec, m);
      return NAMED_ENTITIES.get(name) ?? m;
    },
  );
}

function skipHorizontalWs(s: string, p: number): number {
  while (p < s.length && (s[p] === ' ' || s[p] === '\t')) p++;
  return p;
}

function skipOptionalWsAndOneNewline(s: string, p: number): number {
  p = skipHorizontalWs(s, p);
  if (s[p] === '\r') p++;
  if (s[p] === '\n') {
    p++;
    p = skipHorizontalWs(s, p);
  }
  return p;
}

function parseMarkdownDestination(s: string, start: number, stopAtParen: boolean): { dest: string; next: number } | null {
  if (start >= s.length) return null;
  if (s[start] === '<') {
    let p = start + 1;
    while (p < s.length) {
      const ch = s[p]!;
      if (ch === '\\' && isAsciiPunct(s[p + 1])) { p += 2; continue; }
      if (ch === '>') return { dest: s.slice(start + 1, p), next: p + 1 };
      if (ch === '<' || ch === '\n' || ch === '\r') return null;
      p++;
    }
    return null;
  }
  let p = start;
  let depth = 0;
  while (p < s.length) {
    const ch = s[p]!;
    const code = ch.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) break;
    if (ch === '\\' && isAsciiPunct(s[p + 1])) { p += 2; continue; }
    if (ch === '(') {
      if (++depth > 32) return null;
      p++;
      continue;
    }
    if (ch === ')') {
      if (depth === 0) {
        if (stopAtParen) break;
        return null;
      }
      depth--;
      p++;
      continue;
    }
    p++;
  }
  if (depth !== 0 || p === start) return null;
  return { dest: s.slice(start, p), next: p };
}

function parseMarkdownTitle(s: string, start: number): number {
  const open = s[start];
  if (open !== '"' && open !== "'" && open !== '(') return -1;
  const close = open === '(' ? ')' : open;
  let p = start + 1;
  while (p < s.length) {
    const ch = s[p]!;
    if (ch === '\\' && isAsciiPunct(s[p + 1])) { p += 2; continue; }
    if (open === '(' && ch === '(') return -1;
    if (ch === close) return p + 1;
    p++;
  }
  return -1;
}

function parseInlineLinkTail(s: string, start: number, lastRparen: number, lastGt: number): { dest: string; end: number } | null {
  if (start > lastRparen) return null;
  let p = skipOptionalWsAndOneNewline(s, start);
  if (s[p] === ')') return { dest: '', end: p };
  if (s[p] === '<' && p >= lastGt) return null;
  const parsed = parseMarkdownDestination(s, p, true);
  if (!parsed) return null;
  const wsStart = parsed.next;
  p = skipOptionalWsAndOneNewline(s, wsStart);
  if (s[p] === ')') return { dest: parsed.dest, end: p };
  if (p > wsStart) {
    const titleEnd = parseMarkdownTitle(s, p);
    if (titleEnd === -1) return null;
    p = skipOptionalWsAndOneNewline(s, titleEnd);
    if (s[p] === ')') return { dest: parsed.dest, end: p };
  }
  return null;
}

function parseHtmlOpenTag(
  s: string,
  start: number,
  lastGt: number,
  failedPos: Set<number>,
): { tag: string; selfClosing: boolean; targets: string[]; next: number } | null {
  if (start >= lastGt) return null;
  let p = start + 1;
  while (isTagNameChar(s[p])) p++;
  const tag = s.slice(start + 1, p).toLowerCase();
  if (!tag) return null;
  const afterName = s[p];
  if (afterName !== '>' && afterName !== '/' && !isWs(afterName)) return null;
  const targets: string[] = [];
  const visited: number[] = [];
  const fail = () => { for (const pos of visited) failedPos.add(pos); return null; };
  while (p < s.length) {
    while (isWs(s[p])) p++;
    if (p >= s.length || failedPos.has(p)) return fail();
    visited.push(p);
    if (s[p] === '>') return { tag, selfClosing: false, targets, next: p + 1 };
    if (s[p] === '/' && s[p + 1] === '>') return { tag, selfClosing: true, targets, next: p + 2 };
    if (!isAttrNameStart(s[p])) return fail();
    const nameStart = p;
    while (isTagNameChar(s[p])) p++;
    const attr = s.slice(nameStart, p).toLowerCase();
    while (isWs(s[p])) p++;
    if (s[p] !== '=') continue;
    p++;
    while (isWs(s[p])) p++;
    let val = '';
    if (s[p] === '"' || s[p] === "'") {
      const q = s[p]!;
      const end = s.indexOf(q, p + 1);
      if (end === -1) return fail();
      val = s.slice(p + 1, end);
      p = end + 1;
    } else {
      const valStart = p;
      while (
        p < s.length && !isWs(s[p]) && s[p] !== '>' && s[p] !== '<'
        && s[p] !== '"' && s[p] !== "'" && s[p] !== '`'
        && !(s[p] === '/' && s[p + 1] === '>')
      ) p++;
      if (p === valStart) return fail();
      val = s.slice(valStart, p);
    }
    if ((attr === 'href' || attr === 'src') && val) targets.push(decodeHtmlEntities(val));
  }
  return fail();
}

function findRawTagClose(s: string, tag: 'script' | 'style', from: number): number {
  const re = CLOSE_RAW_TAG[tag];
  re.lastIndex = from;
  const m = re.exec(s);
  if (!m) return -1;
  const end = s.indexOf('>', m.index + tag.length + 2);
  return end === -1 ? -1 : end + 1;
}

function indexBacktickRuns(s: string): Map<number, number[]> {
  const runs = new Map<number, number[]>();
  let i = 0;
  while (i < s.length) {
    if (s[i] !== '`') { i++; continue; }
    const start = i;
    while (s[i] === '`') i++;
    const len = i - start;
    let list = runs.get(len);
    if (!list) { list = []; runs.set(len, list); }
    list.push(start);
  }
  return runs;
}

function scanInlineChunk(s: string, targets: Set<string>): void {
  if (!s.includes('](') && !s.includes('<')) return;
  const backticks = s.includes('`') ? indexBacktickRuns(s) : null;
  const btCursor = new Map<number, number>();
  const lastRparen = s.lastIndexOf(')');
  const lastGt = s.lastIndexOf('>');
  const failedTagPos = new Set<number>();
  let openBrackets = 0;
  let i = 0;
  while (i < s.length) {
    const ch = s[i]!;
    if (ch === '\\' && isAsciiPunct(s[i + 1])) { i += 2; continue; }
    if (ch === '`') {
      const start = i;
      while (s[i] === '`') i++;
      const n = i - start;
      const positions = backticks!.get(n)!;
      let c = btCursor.get(n) ?? 0;
      while (c < positions.length && positions[c]! <= start) c++;
      if (c < positions.length) {
        btCursor.set(n, c + 1);
        i = positions[c]! + n;
      } else {
        btCursor.set(n, positions.length);
      }
      continue;
    }
    if (ch === '<') {
      if (s.startsWith('<!--', i)) {
        const end = s.indexOf('-->', i + 4);
        if (end !== -1) { i = end + 3; continue; }
        i++;
        continue;
      }
      if (isAsciiAlpha(s[i + 1])) {
        const tagRes = parseHtmlOpenTag(s, i, lastGt, failedTagPos);
        if (tagRes) {
          for (const t of tagRes.targets) targets.add(t);
          i = tagRes.next;
          if (!tagRes.selfClosing && (tagRes.tag === 'script' || tagRes.tag === 'style')) {
            const afterClose = findRawTagClose(s, tagRes.tag, i);
            if (afterClose === -1) return;
            i = afterClose;
          }
          continue;
        }
      }
      i++;
      continue;
    }
    if (ch === '[') { openBrackets++; i++; continue; }
    if (ch === ']') {
      if (openBrackets > 0) {
        openBrackets--;
        if (s[i + 1] === '(') {
          const link = parseInlineLinkTail(s, i + 2, lastRparen, lastGt);
          if (link) {
            if (link.dest) targets.add(unescapeMarkdownDestination(link.dest));
            i = link.end + 1;
            continue;
          }
        }
      }
      i++;
      continue;
    }
    i++;
  }
}

function stripBlockquotes(line: string): { bqDepth: number; rest: string } {
  let p = 0;
  let bqDepth = 0;
  while (p < line.length) {
    let spaces = 0;
    let q = p;
    while (spaces < 3 && line[q] === ' ') { spaces++; q++; }
    if (line[q] !== '>') break;
    q++;
    if (line[q] === ' ' || line[q] === '\t') q++;
    p = q;
    bqDepth++;
  }
  return { bqDepth, rest: line.slice(p) };
}

function measureIndent(line: string): { cols: number; index: number } {
  let cols = 0;
  let i = 0;
  while (i < line.length) {
    if (line[i] === ' ') { cols++; i++; }
    else if (line[i] === '\t') { cols += 4 - (cols % 4); i++; }
    else break;
  }
  return { cols, index: i };
}

function stripLeadingCols(line: string, targetCols: number): string {
  let cols = 0;
  let i = 0;
  while (i < line.length && cols < targetCols) {
    if (line[i] === ' ') { cols++; i++; }
    else if (line[i] === '\t') {
      const next = cols + (4 - (cols % 4));
      if (next > targetCols) return ' '.repeat(next - targetCols) + line.slice(i + 1);
      cols = next;
      i++;
    } else break;
  }
  return line.slice(i);
}

function parseRefDefinition(
  lines: readonly string[],
  idx: number,
  content: string,
  bqDepth: number,
): { dest: string; nextIdx: number } | null {
  let p = 0;
  while (p < 3 && content[p] === ' ') p++;
  if (content[p] !== '[') return null;
  p++;
  const labelStart = p;
  let hasNonWs = false;
  while (p < content.length) {
    const ch = content[p]!;
    if (ch === '\\' && isAsciiPunct(content[p + 1])) { hasNonWs = true; p += 2; continue; }
    if (ch === '[') return null;
    if (ch === ']') break;
    if (!isWs(ch)) hasNonWs = true;
    p++;
  }
  if (!hasNonWs || p - labelStart > 999 || content[p] !== ']' || content[p + 1] !== ':') return null;
  let lineText = content;
  let curIdx = idx;
  p = skipHorizontalWs(lineText, p + 2);
  if (p === lineText.length) {
    if (idx + 1 >= lines.length) return null;
    const nextBq = stripBlockquotes(lines[idx + 1]!);
    if (nextBq.bqDepth < bqDepth) return null;
    lineText = nextBq.rest;
    curIdx = idx + 1;
    p = skipHorizontalWs(lineText, 0);
    if (p === lineText.length) return null;
  }
  const parsed = parseMarkdownDestination(lineText, p, false);
  if (!parsed) return null;
  const afterDest = skipHorizontalWs(lineText, parsed.next);
  if (afterDest === lineText.length) return { dest: parsed.dest, nextIdx: curIdx };
  if (afterDest === parsed.next) return null;
  const titleEnd = parseMarkdownTitle(lineText, afterDest);
  if (titleEnd === -1) return null;
  if (skipHorizontalWs(lineText, titleEnd) !== lineText.length) return null;
  return { dest: parsed.dest, nextIdx: curIdx };
}

function consumeBlockRawTag(
  lines: readonly string[],
  idx: number,
  content: string,
  tag: 'script' | 'style',
  targets: Set<string>,
): { nextIdx: number; openTag: 'script' | 'style' | null } | null {
  let openText = content;
  let curIdx = idx;
  while (!openText.includes('>') && curIdx + 1 < lines.length) {
    curIdx++;
    openText += '\n' + lines[curIdx]!;
  }
  const tagRes = parseHtmlOpenTag(openText, openText.indexOf('<'), openText.lastIndexOf('>'), new Set());
  if (!tagRes) return null;
  for (const t of tagRes.targets) targets.add(t);
  if (!tagRes.selfClosing) {
    const afterClose = findRawTagClose(openText, tag, tagRes.next);
    if (afterClose === -1) return { nextIdx: curIdx, openTag: tag };
    const tail = openText.slice(afterClose);
    if (tail.trim()) scanInlineChunk(tail, targets);
    return { nextIdx: curIdx, openTag: null };
  }
  const tail = openText.slice(tagRes.next);
  if (tail.trim()) scanInlineChunk(tail, targets);
  return { nextIdx: curIdx, openTag: null };
}

/**
 * Extract raw link targets from rendered Markdown links, images, reference
 * definitions, and HTML tag `href`/`src` attributes, ignoring fenced/indented
 * code blocks, code spans, HTML comments, `<script>`/`<style>` bodies, and
 * plain prose. Runs in strictly linear time with zero external dependencies.
 */
export function extractMarkdownLinkTargets(text: string): string[] {
  const targets = new Set<string>();
  const lines = text.split(/\r?\n/);
  const chunk: string[] = [];
  let inParagraph = false;
  let fence: { char: string; len: number; bqDepth: number; containerIndent: number } | null = null;
  let inHtmlComment = false;
  let rawBlockTag: 'script' | 'style' | null = null;
  let prevBqDepth = 0;
  const listIndents: number[] = [];

  const flush = () => {
    if (chunk.length) {
      scanInlineChunk(chunk.join('\n'), targets);
      chunk.length = 0;
    }
    inParagraph = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    if (inHtmlComment) {
      const end = rawLine.indexOf('-->');
      if (end === -1) continue;
      inHtmlComment = false;
      const tail = rawLine.slice(end + 3);
      if (tail.trim()) scanInlineChunk(tail, targets);
      continue;
    }
    if (rawBlockTag) {
      const afterClose = findRawTagClose(rawLine, rawBlockTag, 0);
      if (afterClose === -1) continue;
      rawBlockTag = null;
      const tail = rawLine.slice(afterClose);
      if (tail.trim()) scanInlineChunk(tail, targets);
      continue;
    }

    const { bqDepth, rest: afterBq } = stripBlockquotes(rawLine);
    if (fence) {
      if (bqDepth < fence.bqDepth) {
        fence = null;
      } else {
        const inner = stripLeadingCols(afterBq, fence.containerIndent);
        const closeMatch = FENCE_OPEN.exec(inner);
        if (closeMatch && closeMatch[1]![0] === fence.char && closeMatch[1]!.length >= fence.len && !closeMatch[2]!.trim()) {
          fence = null;
        }
        continue;
      }
    }

    if (bqDepth !== prevBqDepth) {
      flush();
      listIndents.length = 0;
      prevBqDepth = bqDepth;
    }

    if (!afterBq.trim()) {
      flush();
      continue;
    }

    const { cols } = measureIndent(afterBq);
    while (listIndents.length && cols < listIndents[listIndents.length - 1]!) listIndents.pop();
    let containerIndent = listIndents.length ? listIndents[listIndents.length - 1]! : 0;
    let content = stripLeadingCols(afterBq, containerIndent);

    if (!inParagraph && measureIndent(content).cols >= 4) {
      continue;
    }

    const listMatch = LIST_MARKER.exec(content);
    if (listMatch) {
      flush();
      const markerWidth = listMatch[1]!.length + listMatch[2]!.length + (listMatch[3] ? Math.min(listMatch[3].length, 4) : 1);
      containerIndent += markerWidth;
      listIndents.push(containerIndent);
      content = listMatch[4] ?? '';
      if (!content.trim()) continue;
    }

    const fenceMatch = FENCE_OPEN.exec(content);
    if (fenceMatch && (fenceMatch[1]![0] !== '`' || !fenceMatch[2]!.includes('`'))) {
      flush();
      fence = { char: fenceMatch[1]![0]!, len: fenceMatch[1]!.length, bqDepth, containerIndent };
      continue;
    }

    const trimmedStart = content.trimStart();
    if (content.length - trimmedStart.length <= 3 && trimmedStart.startsWith('<!--')) {
      flush();
      const end = trimmedStart.indexOf('-->', 4);
      if (end === -1) {
        inHtmlComment = true;
      } else {
        const tail = trimmedStart.slice(end + 3);
        if (tail.trim()) scanInlineChunk(tail, targets);
      }
      continue;
    }

    const rawStart = BLOCK_RAW_START.exec(content);
    if (rawStart) {
      flush();
      const consumed = consumeBlockRawTag(lines, i, content, rawStart[1]!.toLowerCase() as 'script' | 'style', targets);
      if (consumed) {
        i = consumed.nextIdx;
        rawBlockTag = consumed.openTag;
        continue;
      }
    }

    if (ATX_HEADING.test(content)) {
      flush();
      scanInlineChunk(content, targets);
      continue;
    }

    if (!inParagraph && THEMATIC_BREAK.test(content)) {
      flush();
      continue;
    }

    if (!inParagraph) {
      const refDef = parseRefDefinition(lines, i, content, bqDepth);
      if (refDef) {
        if (refDef.dest) targets.add(unescapeMarkdownDestination(refDef.dest));
        i = refDef.nextIdx;
        continue;
      }
    }

    chunk.push(content);
    inParagraph = true;
  }
  flush();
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
