/**
 * Language-agnostic text analysis and safe hunk cutting for slice planning:
 * comment/string blanking, indentation-step detection, bracket/code line state,
 * statement-boundary cutting, and symbol-shaped token helpers.
 */
import { diffLines } from 'diff';
import { measureDiffPartLines } from './plan-hunk-parse';
import type { LineCountMode } from './types';
import type { Hunk, HunkFile } from './verify-hunks';

const IDENT_RE = /[A-Za-z_$][A-Za-z0-9_$]*/g;
const MIN_NAME = 3;
const JOIN_GAP_LINES = 3;
/** Cuts inside a run of changed lines fall only at top-level or one-indent-in member boundaries. */
const MAX_CUT_DEPTH = 1;

const STOP_WORDS = new Set((
  'abstract and any args as assert async await bool boolean break byte case catch char class const continue crate debugger declare def default defer del delete ' +
  'do double dyn elif else enum err error except export extends extern false final finally float fn for from func function get global go if impl implements import ' +
  'in include infer inline instanceof int interface internal is keyof lambda len let long loop macro match mod module mut namespace native never new nil none not null ' +
  'number object of ok operator or override package pass private protected pub public raise readonly ref require return satisfies self set short signed sizeof some ' +
  'static str string struct super switch symbol synchronized template then this throw throws trait true try type typedef typeof undefined union unique unknown unsafe ' +
  'unsigned use using val var virtual void volatile where while with yield'
).split(' '));

const DECL_KEYWORDS = 'function|class|interface|type|enum|const|let|var|val|def|fn|struct|trait|mod|module|namespace|func|union|record|object|typedef|macro';
const VARIABLE_KEYWORDS = new Set(['const', 'let', 'var', 'val']);
const UNPACK_DECL_RE = /(?:^|[^A-Za-z0-9_$.])(?:const|let|var|val)[ \t]*[[{(]([^=]*)[\]})][ \t]*(?::[^=]*)?=/;
const KEYWORD_DECL_RE = new RegExp('(?:^|[^A-Za-z0-9_$.])(' + DECL_KEYWORDS + ')\\*?[ \\t]+(?:\\([^)]*\\)[ \\t]*)?([A-Za-z_$][A-Za-z0-9_$]*)', 'g');
const MODIFIERS = 'export|public|private|protected|static|async|abstract|readonly|override|declare|pub(?:\\([a-z ]+\\))?|final|virtual|get|set|default|unsafe|extern|open|internal';
const MEMBER_DECL_RE = new RegExp('^[ \\t]*(?:(?:' + MODIFIERS + ')[ \\t]+)*([A-Za-z_$][A-Za-z0-9_$]*)[ \\t]*(?:<[^<>()]*>)?[ \\t]*([?!])?[ \\t]*([(:=])(.*)$');
const IMPORT_LINE_RE = /^[ \t]*(?:import\b|from[ \t]+\S+[ \t]+import\b|(?:pub(?:\([a-z ]+\))?[ \t]+)?use[ \t]|using[ \t]|extern[ \t]+crate\b|export[ \t]*(?:\*|\{|type[ \t]*\{))/;

export interface TextSymbols {
  top: Set<string>;
  member: Set<string>;
  local: Set<string>;
  signature: Set<string>;
  imports: Set<string>;
  refs: Set<string>;
}

/** 1-based inclusive line span of a chunk in the base (old) and trunk (new) files; 0 when empty on that side. */
export interface ChunkSpan {
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
}

export interface LineStates {
  depth: number[];
  stack: string[];
  code: boolean[];
  sound: boolean;
}

export interface SideLayout {
  lineCount: number;
  depth: number[];
  sound: boolean;
  scrubbed: string[];
}

export interface CutChunksResult {
  segs: HunkFile['segs'];
  hunks: Hunk[];
  regionOf: number[];
  glued: boolean[];
  scopeOf: string[];
  spans: ChunkSpan[];
}

export function textLineCount(text: string): number {
  if (text === '') return 0;
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

function indentWidth(line: string): number {
  return (/^[ \t]*/.exec(line)?.[0] ?? '').replace(/\t/g, '    ').length;
}

function usableName(word: string): boolean {
  return word.length >= MIN_NAME && !STOP_WORDS.has(word) && !/^[0-9_$]+$/.test(word);
}

const CLOSE_TO_OPEN: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

function depthDelta(line: string): number {
  let d = 0;
  for (const ch of line) {
    if (ch === '(' || ch === '[' || ch === '{') d += 1;
    else if (ch === ')' || ch === ']' || ch === '}') d -= 1;
  }
  return d;
}

function advanceStack(open: string[], line: string): boolean {
  let ok = true;
  for (const ch of line) {
    if (ch === '(' || ch === '[' || ch === '{') {
      open.push(ch);
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (open.length === 0 || open[open.length - 1] !== CLOSE_TO_OPEN[ch]) ok = false;
      else open.pop();
    }
  }
  return ok;
}

function scanRawQuoted(text: string, i: number): { quoteAt: number; end: number } | null {
  const n = text.length;
  if (i > 0 && /[A-Za-z0-9_$]/.test(text[i - 1]!)) return null;
  let k = i;
  if ((text[k] === 'b' || text[k] === 'c') && text[k + 1] === 'r') k += 2;
  else if (text[k] === 'r') k += 1;
  else return null;
  let hashes = 0;
  while (k < n && text[k] === '#') {
    hashes += 1;
    k += 1;
  }
  if (text[k] !== '"') return null;
  const quoteAt = k;
  const close = '"' + '#'.repeat(hashes);
  const found = text.indexOf(close, quoteAt + 1);
  return found < 0 ? null : { quoteAt, end: found + close.length };
}

function isLifetimeQuote(text: string, i: number): boolean {
  if (text[i] !== "'" || i + 1 >= text.length) return false;
  if (!/[A-Za-z_]/.test(text[i + 1]!)) return false;
  let k = i + 2;
  while (k < text.length && /[A-Za-z0-9_]/.test(text[k]!)) k += 1;
  if (text[k] === "'") return false;
  const prev = i > 0 ? text[i - 1]! : '';
  if (prev === '&' || prev === '<') return true;
  let p = i - 1;
  while (p >= 0 && (text[p] === ' ' || text[p] === '\t')) p -= 1;
  const prevSig = p >= 0 ? text[p]! : '';
  const next = text[k] ?? '';
  if (prevSig === '&' || prevSig === '<' || prevSig === '+') return true;
  if (prevSig === ':') return next === '>' || next === ',' || next === '+' || next === ')' || next === ' ' || next === '{';
  if (prevSig === ',') return next === '>' || next === ',' || next === '+' || (next === ':' && /^:[ \t]*'[A-Za-z_]/.test(text.slice(k, k + 24)));
  return false;
}

function scanTripleQuote(text: string, i: number, quote: string): number {
  const triple = quote + quote + quote;
  let j = i + 3;
  while (j < text.length) {
    if (text[j] === '\\') {
      j += 2;
      continue;
    }
    if (text.startsWith(triple, j)) return j + 3;
    j += 1;
  }
  return -1;
}

function scanTemplateSpan(text: string, start: number, spans?: Array<[number, number]>): { out: string; next: number } | null {
  const n = text.length;
  let out = '`';
  let i = start + 1;
  let segStart = start;
  while (i < n) {
    const ch = text[i]!;
    if (ch === '\\' && i + 1 < n) {
      out += text[i + 1] === '\n' ? ' \n' : '  ';
      i += 2;
      continue;
    }
    if (ch === '`') {
      spans?.push([segStart, i]);
      return { out: out + '`', next: i + 1 };
    }
    if (ch === '$' && text[i + 1] === '{') {
      spans?.push([segStart, i]);
      out += ' {';
      i += 2;
      let brace = 1;
      while (i < n && brace > 0) {
        const c = text[i]!;
        if (c === '/' && text[i + 1] === '/') {
          while (i < n && text[i] !== '\n') i += 1;
          continue;
        }
        if (c === '/' && text[i + 1] === '*') {
          const end = text.indexOf('*/', i + 2);
          const stop = end < 0 ? n : end + 2;
          spans?.push([i, stop]);
          out += text.slice(i, stop).replace(/[^\n]/g, ' ');
          i = stop;
          continue;
        }
        if (c === '`') {
          const nested = scanTemplateSpan(text, i, spans);
          if (nested) {
            out += nested.out;
            i = nested.next;
            continue;
          }
        }
        if (c === '"' || c === "'") {
          let j = i + 1;
          while (j < n && text[j] !== c && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
          if (j < n && text[j] === c) {
            out += c + text.slice(i + 1, j).replace(/[^\n]/g, ' ') + c;
            i = j + 1;
            continue;
          }
        }
        if (c === '{') brace += 1;
        else if (c === '}') brace -= 1;
        out += c;
        i += 1;
      }
      segStart = i;
      continue;
    }
    out += ch === '\n' ? '\n' : ' ';
    i += 1;
  }
  return null;
}

/**
 * Blanks comments and string contents while preserving every line break, so prose words and
 * block-comment leading-space lines are never read as code or indentation steps.
 */
export function scrubNoise(text: string, spans?: Array<[number, number]>): string {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (ch === '/' && next === '/') {
      while (i < n && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      spans?.push([i, stop]);
      out += text.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
      continue;
    }
    if (ch === '#' && (next === ' ' || next === '!' || next === '\n' || next === undefined) && /(^|\n)[ \t]*$/.test(out.slice(-200))) {
      while (i < n && text[i] !== '\n') i += 1;
      continue;
    }
    if ((ch === '"' || ch === "'") && text[i + 1] === ch && text[i + 2] === ch) {
      const stop = scanTripleQuote(text, i, ch);
      if (stop > i) {
        spans?.push([i, stop - 1]);
        out += ch + text.slice(i + 1, stop - 1).replace(/[^\n]/g, ' ') + ch;
        i = stop;
        continue;
      }
    }
    if (ch === '`') {
      const tpl = scanTemplateSpan(text, i, spans);
      if (tpl) {
        out += tpl.out;
        i = tpl.next;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (ch === 'r' || ch === 'b' || ch === 'c') {
      const raw = scanRawQuoted(text, i);
      if (raw) {
        spans?.push([raw.quoteAt, raw.end - 1]);
        out += text.slice(i, raw.quoteAt + 1) + text.slice(raw.quoteAt + 1, raw.end - 1).replace(/[^\n]/g, ' ') + text[raw.end - 1]!;
        i = raw.end;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      if (ch === "'" && isLifetimeQuote(text, i)) {
        out += ch;
        i += 1;
        continue;
      }
      let j = i + 1;
      while (j < n && text[j] !== ch && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
      if (j < n && text[j] === ch) {
        spans?.push([i, j]);
        out += ch + text.slice(i + 1, j).replace(/[^\n]/g, ' ') + ch;
        i = j + 1;
        continue;
      }
      if ((ch === '"' || ch === "'") && j < n && text[j] === '\n') {
        const prev = i > 0 ? text[i - 1]! : '';
        const allowOpen = ch === '"'
          ? prev !== '/' && prev !== "'" && prev !== '`'
          : !prev || /[\s=(\[,:;{!&|?+-]/.test(prev);
        if (allowOpen) {
          let k = j + 1;
          while (k < n && text[k] !== ch) {
            if (ch === '"' && text[k] === '\\') k += 2;
            else if (ch === "'" && text[k] === '\\' && text[k + 1] === "'") k += 2;
            else k += 1;
          }
          const after = k + 1 < n ? text[k + 1]! : '';
          if (k < n && text[k] === ch && (!after || /[\s;,\)\]}.:+?|&=!<>/]/.test(after))) {
            spans?.push([i, k]);
            out += ch + text.slice(i + 1, k).replace(/[^\n]/g, ' ') + ch;
            i = k + 1;
            continue;
          }
        }
      }
      out += ch;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Width of one indentation step in a file. Comments are blanked before measuring, so leading
 * spaces on block-comment continuation lines never register as a 1-space indentation unit.
 */
export function indentUnit(text: string): number {
  const seen = new Map<number, number>();
  let indented = 0;
  for (const line of scrubNoise(text).split('\n')) {
    if (line.trim() === '') continue;
    const w = indentWidth(line);
    if (w === 0) continue;
    indented += 1;
    seen.set(w, (seen.get(w) ?? 0) + 1);
  }
  const floor = Math.max(1, Math.ceil(indented * 0.05));
  const widths = [...seen.keys()].sort((a, b) => a - b);
  return widths.find((w) => seen.get(w)! >= floor) ?? widths[0] ?? 4;
}

/**
 * Per-line bracket depth and code-vs-comment/string state across a file.
 * `sound` is false when brackets never balance.
 */
export function lineStates(text: string): LineStates {
  const spans: Array<[number, number]> = [];
  const scrubbed = scrubNoise(text, spans).split('\n');
  const depth: number[] = [];
  const stack: string[] = [];
  const code: boolean[] = [];
  const open: string[] = [];
  let sound = true;
  for (const line of scrubbed) {
    depth.push(open.length);
    stack.push(open.join(''));
    if (!advanceStack(open, line)) sound = false;
  }
  if (open.length !== 0) sound = false;
  spans.sort((a, b) => a[0] - b[0]);
  let at = 0;
  let span = 0;
  for (const line of text.split('\n')) {
    while (span < spans.length && spans[span]![1] < at) span += 1;
    code.push(!(span < spans.length && spans[span]![0] < at && spans[span]![1] >= at));
    at += line.length + 1;
  }
  return { depth, stack, code, sound };
}

/** Cached scrubbed-line and bracket-depth layout for mapping unchanged declaration lines to their owned blocks. */
export function buildSideLayout(text: string): SideLayout {
  const scrubbed = scrubNoise(text).split('\n');
  if (text.endsWith('\n') && scrubbed.length > 0 && scrubbed[scrubbed.length - 1] === '') scrubbed.pop();
  const depth: number[] = [];
  const open: string[] = [];
  let sound = true;
  for (const line of scrubbed) {
    depth.push(open.length);
    if (!advanceStack(open, line)) sound = false;
  }
  if (open.length !== 0) sound = false;
  return { lineCount: scrubbed.length, depth, sound, scrubbed };
}

/**
 * Returns the 1-based inclusive line span of the declaration/block owned by or enclosing [lo, hi],
 * supporting both brace/bracket blocks (including multi-line headers and Allman braces) and indented blocks.
 */
export function enclosingBlockSpan(layout: SideLayout, lo: number, hi: number): [number, number] | null {
  const n = layout.lineCount;
  if (n === 0 || lo < 1 || lo > n) return null;
  const idx = lo - 1;
  const endHi = Math.min(Math.max(hi, lo), n) - 1;
  const depthAfter = (k: number): number => (k + 1 < n ? layout.depth[k + 1]! : 0);
  const nextNonBlank = (from: number): number => {
    for (let k = from; k < n; k += 1) if (layout.scrubbed[k]!.trim() !== '') return k;
    return -1;
  };
  const closeFrom = (start: number, baseDepth: number): number => {
    let j = start;
    while (j < n && depthAfter(j) > baseDepth) j += 1;
    return Math.min(j, n - 1);
  };
  if (layout.sound) {
    const d0 = layout.depth[idx]!;
    const dAfterHi = depthAfter(endHi);
    if (dAfterHi > d0) {
      let end = closeFrom(endHi + 1, d0);
      if (depthAfter(end) === d0 && !/[;}][ \t]*$/.test(layout.scrubbed[end]!)) {
        const next = nextNonBlank(end + 1);
        if (next >= 0 && layout.depth[next] === d0 && depthAfter(next) > d0 && /^\s*(?:\{|where\b|throws\b|->|:)/.test(layout.scrubbed[next]!)) {
          end = closeFrom(next + 1, d0);
        }
      }
      return [lo, end + 1];
    }
    if (dAfterHi === d0 && !/[;}][ \t]*$/.test(layout.scrubbed[endHi]!)) {
      const next = nextNonBlank(endHi + 1);
      if (next >= 0 && layout.depth[next] === d0 && depthAfter(next) > d0 && /^\s*\{/.test(layout.scrubbed[next]!)) {
        return [lo, closeFrom(next + 1, d0) + 1];
      }
    }
  }
  const headLine = layout.scrubbed[idx]!;
  if (headLine.trim() !== '' && !/[;}][ \t]*$/.test(headLine)) {
    const baseW = indentWidth(headLine);
    const next = nextNonBlank(endHi + 1);
    if (next >= 0 && indentWidth(layout.scrubbed[next]!) > baseW) {
      let lastBody = next;
      for (let j = next; j < n; j += 1) {
        const t = layout.scrubbed[j]!;
        if (t.trim() === '') continue;
        if (indentWidth(t) <= baseW) break;
        lastBody = j;
      }
      return [lo, lastBody + 1];
    }
  }
  if (layout.sound && layout.depth[idx]! > 0) {
    const d0 = layout.depth[idx]!;
    for (let p = idx - 1; p >= 0; p -= 1) {
      if (layout.depth[p]! < d0 && depthAfter(p) >= d0) {
        return [p + 1, closeFrom(idx, layout.depth[p]!) + 1];
      }
    }
  }
  return null;
}

export function enclosingNames(text: string): string[] {
  const out: string[] = [];
  let current = '';
  for (const line of scrubNoise(text).split('\n')) {
    if (line.trim() !== '' && indentWidth(line) === 0 && !/^[)\]}]/.test(line)) {
      current = [...line.matchAll(KEYWORD_DECL_RE)].find((m) => usableName(m[2]!))?.[2] ?? '';
    }
    out.push(current);
  }
  return out;
}

export function nameTokens(scrubbed: string): Set<string> {
  const out = new Set<string>();
  for (const m of scrubbed.matchAll(IDENT_RE)) if (usableName(m[0])) out.add(m[0]);
  return out;
}

function memberLineDeclares(opener: string, rest: string): boolean {
  if (opener !== '(') return true;
  const tail = rest.trimEnd();
  if (tail === '' || tail.endsWith('{') || tail.endsWith('(') || tail.endsWith(',') || tail.endsWith('=>')) return true;
  return /\)[ \t]*(?::|->|\{|=>|where\b|throws\b)/.test(tail);
}

function bodyless(lines: readonly string[], at: number): boolean {
  let depth = 0;
  let text = '';
  for (let i = at; i < lines.length && i < at + 40; i += 1) {
    text += lines[i]! + '\n';
    depth += depthDelta(lines[i]!);
    if (depth <= 0) break;
  }
  return depth === 0 && /;[ \t]*\n$/.test(text) && !/(?:^|[^=!<>])=(?![=>])/.test(text);
}

export function textSymbols(text: string, unit: number): TextSymbols {
  const scrubbed = scrubNoise(text);
  const out: TextSymbols = { top: new Set(), member: new Set(), signature: new Set(), local: new Set(), imports: new Set(), refs: new Set() };
  const lines = scrubbed.split('\n').filter((l) => l.trim() !== '');
  const floor = lines.length > 0 ? Math.min(...lines.map(indentWidth)) : 0;
  const inner = new Set<string>();
  const bound = new Set<string>();
  let importDepth = 0;
  let reexport = false;
  for (const [at, line] of lines.entries()) {
    const opens = importDepth === 0 ? IMPORT_LINE_RE.exec(line) : null;
    if (opens) reexport = /^[ \t]*(?:export|pub)\b/.test(line);
    if (opens || importDepth > 0) {
      for (const n of nameTokens(line)) {
        (reexport ? out.top : out.imports).add(n);
        bound.add(n);
      }
      importDepth = Math.max(0, importDepth + depthDelta(line));
      continue;
    }
    const w = indentWidth(line);
    const scoped = w === floor ? out.local : inner;
    const bucket = w === 0 ? out.top : w <= unit ? out.member : scoped;
    for (const m of line.matchAll(KEYWORD_DECL_RE)) {
      if (!usableName(m[2]!)) continue;
      const target = w > 0 && VARIABLE_KEYWORDS.has(m[1]!) ? scoped : bucket;
      target.add(m[2]!);
      if (target === out.member && !VARIABLE_KEYWORDS.has(m[1]!) && bodyless(lines, at)) out.signature.add(m[2]!);
    }
    const member = MEMBER_DECL_RE.exec(line);
    if (member && usableName(member[1]!) && memberLineDeclares(member[3]!, member[4]!)) {
      (w > 0 && member[3] === '=' ? scoped : bucket).add(member[1]!);
      if (bucket === out.member && member[2] !== '?' && member[3] !== '=' && bodyless(lines, at)) out.signature.add(member[1]!);
    }
    const unpacked = UNPACK_DECL_RE.exec(line);
    if (unpacked) for (const n of nameTokens(unpacked[1]!)) (w > 0 ? scoped : bucket).add(n);
  }
  for (const n of nameTokens(scrubbed)) {
    if (!out.top.has(n) && !out.member.has(n) && !out.local.has(n) && !inner.has(n)) out.refs.add(n);
  }
  for (const n of bound) out.refs.add(n);
  return out;
}

export function quotedPaths(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/['"`]([^'"`\s]{2,200})['"`]/g)) {
    if (m[1]!.includes('/') || m[1]!.startsWith('.')) out.push(m[1]!);
  }
  return out;
}

export function messageNames(message: string): string[] {
  const out: string[] = [];
  const push = (word: string): void => {
    if (usableName(word) && !out.includes(word)) out.push(word);
  };
  for (const m of message.matchAll(/['"`]([^'"`\n]{1,200})['"`]/g)) {
    for (const w of m[1]!.match(IDENT_RE) ?? []) push(w);
  }
  return out;
}

/**
 * Cuts a block of lines at balanced-bracket, shallowest-indentation statement starts that pass
 * `mayCut`. Leading comment lines stay with the declaration below them. Joining returns `block`
 * byte for byte; unbalanced blocks return whole.
 */
export function statementChunks(block: string, mayCut?: (line: number) => boolean): string[] {
  const lines = block.split('\n');
  const trailing = lines[lines.length - 1] === '' ? lines.pop() !== undefined : false;
  if (lines.length < 2) return [block];
  const spans: Array<[number, number]> = [];
  const joined = lines.join('\n');
  const scrubbed = scrubNoise(joined, spans).split('\n');
  const codeLines = scrubbed.filter((l) => l.trim() !== '');
  if (codeLines.length === 0) return [block];
  const floor = Math.min(...codeLines.map(indentWidth));
  const inCode: boolean[] = [];
  spans.sort((a, b) => a[0] - b[0]);
  let off = 0;
  let sp = 0;
  for (const line of lines) {
    while (sp < spans.length && spans[sp]![1] < off) sp += 1;
    inCode.push(!(sp < spans.length && spans[sp]![0] < off && spans[sp]![1] >= off));
    off += line.length + 1;
  }
  const cuts: number[] = [];
  const open: string[] = [];
  let sound = true;
  let sawCode = false;
  for (let i = 0; i < lines.length; i += 1) {
    const code = scrubbed[i]!;
    const blank = code.trim() === '';
    if (!blank && sawCode && open.length === 0 && inCode[i] && indentWidth(code) === floor && !/^[ \t]*[)\]}.,?:|&+*=]/.test(code) && (mayCut?.(i) ?? true)) {
      let at = i;
      while (at > 0 && inCode[at] && scrubbed[at - 1]!.trim() === '' && lines[at - 1]!.trim() !== '') at -= 1;
      if (at > (cuts[cuts.length - 1] ?? 0) && inCode[at]) cuts.push(at);
    }
    if (!blank) sawCode = true;
    if (!advanceStack(open, code)) sound = false;
  }
  if (!sound || open.length !== 0 || cuts.length === 0) return [block];
  const out: string[] = [];
  let from = 0;
  for (const cut of [...cuts, lines.length]) {
    out.push(lines.slice(from, cut).join('\n') + (cut < lines.length || trailing ? '\n' : ''));
    from = cut;
  }
  return out;
}

/**
 * Cuts a diff between two texts into safe chunks with exact 1-based line spans on both sides.
 * Never splits inside a comment, string literal, unbalanced brackets, or between removed and
 * inserted sides of a run that opens or closes a multi-line string or bracket pair.
 */
export function cutChunks(fromText: string, toText: string, lineMode: LineCountMode): CutChunksResult {
  const segs: HunkFile['segs'] = [];
  const hunks: Hunk[] = [];
  const regionOf: number[] = [];
  const glued: boolean[] = [];
  const scopeOf: string[] = [];
  const spans: ChunkSpan[] = [];
  let region = -1;
  let gap = Number.POSITIVE_INFINITY;
  let run: { old: string; neu: string; oldAt: number; neuAt: number } | null = null;
  const before = lineStates(fromText);
  const after = lineStates(toText);
  const enclosing = enclosingNames(toText);
  let oldAt = 0;
  let neuAt = 0;
  let open = false;

  const cutIn = (state: LineStates, start: number) => (line: number): boolean =>
    state.sound && state.code[start] !== false && state.code[start + line] === true &&
    (state.depth[start + line] ?? 0) <= MAX_CUT_DEPTH && (state.stack[start + line] ?? '') === (state.stack[start] ?? '');
  const same = (a: number, b: number): boolean =>
    (before.code[a] ?? true) === (after.code[b] ?? true) && (before.stack[a] ?? '') === (after.stack[b] ?? '');
  const neutral = (state: LineStates, at: number, len: number): boolean =>
    state.sound && state.code[at] !== false && state.code[at + len] !== false && (state.stack[at] ?? '') === (state.stack[at + len] ?? '');

  const flush = (): void => {
    if (!run) return;
    const glue = open && hunks.length > 0;
    if (gap > JOIN_GAP_LINES && !glue) region += 1;
    gap = 0;
    const gone = run.old === '' ? [] : statementChunks(run.old, cutIn(before, run.oldAt));
    const made = run.neu === '' ? [] : statementChunks(run.neu, cutIn(after, run.neuAt));
    const oldLen = textLineCount(run.old);
    const neuLen = textLineCount(run.neu);
    const canSplitSides = !glue && neutral(before, run.oldAt, oldLen) && neutral(after, run.neuAt, neuLen);
    const whole = !canSplitSides || (gone.length === 1 && made.length === 1);
    const pieces: Array<{ oldText: string; newText: string; span: ChunkSpan; scopeLine: number }> = [];
    if (whole) {
      pieces.push({
        oldText: run.old,
        newText: run.neu,
        span: {
          oldStart: oldLen > 0 ? run.oldAt + 1 : 0,
          oldEnd: oldLen > 0 ? run.oldAt + oldLen : 0,
          newStart: neuLen > 0 ? run.neuAt + 1 : 0,
          newEnd: neuLen > 0 ? run.neuAt + neuLen : 0,
        },
        scopeLine: run.neuAt,
      });
    } else {
      let oPos = run.oldAt;
      for (const t of gone) {
        const n = textLineCount(t);
        pieces.push({
          oldText: t, newText: '',
          span: { oldStart: n > 0 ? oPos + 1 : 0, oldEnd: n > 0 ? oPos + n : 0, newStart: 0, newEnd: 0 },
          scopeLine: run.neuAt,
        });
        oPos += n;
      }
      let nPos = run.neuAt;
      for (const t of made) {
        const n = textLineCount(t);
        pieces.push({
          oldText: '', newText: t,
          span: { oldStart: 0, oldEnd: 0, newStart: n > 0 ? nPos + 1 : 0, newEnd: n > 0 ? nPos + n : 0 },
          scopeLine: nPos,
        });
        nPos += n;
      }
    }
    for (const p of pieces) {
      const h: Hunk = { id: hunks.length, oldText: p.oldText, newText: p.newText, lines: measureDiffPartLines(p.oldText, p.newText, lineMode) };
      hunks.push(h);
      glued.push(glue);
      scopeOf.push((after.depth[p.scopeLine] ?? 0) >= 1 ? enclosing[p.scopeLine] ?? '' : '');
      regionOf.push(region);
      spans.push(p.span);
      segs.push({ hunk: h });
    }
    run = null;
  };

  for (const part of diffLines(fromText, toText)) {
    if (part.added || part.removed) {
      run ??= { old: '', neu: '', oldAt, neuAt };
      if (part.added) {
        run.neu += part.value;
        neuAt += textLineCount(part.value);
      } else {
        run.old += part.value;
        oldAt += textLineCount(part.value);
      }
      continue;
    }
    flush();
    open = !same(oldAt, neuAt) || (before.code[oldAt] === false) || (after.code[neuAt] === false);
    oldAt += textLineCount(part.value);
    neuAt += textLineCount(part.value);
    gap += textLineCount(part.value);
    segs.push({ same: part.value });
  }
  flush();
  return { segs, hunks, regionOf, glued, scopeOf, spans };
}
