import * as crypto from 'node:crypto';
import { createTwoFilesPatch, diffLines } from 'diff';
import { resolveTsSpecifier, stripCodeComments } from './name-deps';
import { extractTsNamedImports } from './name-deps-match';
import type { LineCountMode } from './types';

export interface DelimiterState {
  brace: number;
  paren: number;
  bracket: number;
  inBlockComment: boolean;
  inString: string | null;
  inClassOrImpl: boolean;
  tplStack?: number[];
  underflow?: boolean;
}

const REGEX_PREFIX_WORD_RE = /(?:^|[^A-Za-z0-9_$.])(?:return|typeof|case|in|of|void|delete|throw|new|yield|await|else)\s*$/;

function regexLiteralEnd(text: string, start: number, lastCodeChar: string): number {
  if (lastCodeChar && !'(,=:[!&|?{};+-*%~^'.includes(lastCodeChar) && !REGEX_PREFIX_WORD_RE.test(text.slice(Math.max(0, start - 12), start))) return -1;
  let inClass = false;
  for (let j = start + 1; j < text.length; j++) {
    const c = text[j]!;
    if (c === '\n') return -1;
    if (c === '\\') j++;
    else if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) return j;
  }
  return -1;
}

export interface AtomicEditItem {
  id: number;
  oldText: string;
  newText: string;
  isImport: boolean;
  importTarget: string | null;
  boundNames: string[];
  isSideEffectImport: boolean;
  declaredName?: string;
  referencedIdents: Set<string>;
  lines: number;
  peelableByStructure: boolean;
  isShell?: boolean;
  atTopLevel: boolean;
  startBrace: number;
  startInClass: boolean;
}

export type FileSegment =
  | { kind: 'anchor'; text: string }
  | { kind: 'edit'; edit: AtomicEditItem };

export interface DecomposedFile {
  segments: FileSegment[];
  edits: AtomicEditItem[];
  isNewFile: boolean;
}

const KEYWORDS = new Set([
  'abstract', 'any', 'as', 'async', 'await', 'boolean', 'break', 'case', 'catch', 'class',
  'const', 'continue', 'debugger', 'declare', 'default', 'delete', 'do', 'else', 'enum',
  'export', 'extends', 'false', 'finally', 'fn', 'for', 'from', 'function', 'get', 'if',
  'impl', 'implements', 'import', 'in', 'instanceof', 'interface', 'is', 'keyof', 'let',
  'match', 'mod', 'mut', 'namespace', 'never', 'new', 'null', 'number', 'object', 'of',
  'override', 'private', 'protected', 'pub', 'public', 'readonly', 'ref', 'return', 'satisfies',
  'self', 'Self', 'set', 'static', 'string', 'struct', 'super', 'switch', 'symbol', 'this',
  'throw', 'trait', 'true', 'try', 'type', 'typeof', 'undefined', 'unknown', 'unsafe', 'use',
  'var', 'void', 'where', 'while', 'yield',
]);

export function splitLinesPreserveEol(text: string): string[] {
  if (!text) return [];
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      out.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

export function countTextLines(text: string): number {
  return splitLinesPreserveEol(text).length;
}

export function advanceDelimiterState(
  text: string,
  lang: 'ts' | 'rust',
  init?: DelimiterState,
): { state: DelimiterState; sawCode: boolean; lastCodeChar: string; inClassOrImpl: boolean } {
  const st: DelimiterState = init
    ? { ...init, tplStack: [...(init.tplStack ?? [])] }
    : { brace: 0, paren: 0, bracket: 0, inBlockComment: false, inString: null, inClassOrImpl: false, tplStack: [] };
  const tplStack = st.tplStack!;
  let sawCode = false;
  let lastCodeChar = '';
  let topHeaderBuf = '';
  const n = text.length;
  let i = 0;

  while (i < n) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (st.inBlockComment) {
      if (ch === '*' && next === '/') {
        st.inBlockComment = false;
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (st.inString) {
      if (ch === '\\' && i + 1 < n) {
        i += 2;
        continue;
      }
      if (ch === st.inString) st.inString = null;
      else if (st.inString === '`' && ch === '$' && next === '{') {
        tplStack.push(st.brace);
        st.brace++;
        st.inString = null;
        i++;
      }
      i++;
      continue;
    }
    if (ch === '}' && tplStack.length > 0 && tplStack[tplStack.length - 1] === st.brace - 1) {
      tplStack.pop();
      st.brace--;
      st.inString = '`';
      i++;
      continue;
    }
    if (lang === 'ts' && ch === '/' && next !== '/' && next !== '*') {
      const end = regexLiteralEnd(text, i, lastCodeChar);
      if (end > i) {
        sawCode = true;
        lastCodeChar = '/';
        i = end + 1;
        continue;
      }
    }
    if (ch === '/' && next === '/') {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      st.inBlockComment = true;
      i += 2;
      continue;
    }
    if (ch === '"' || (lang === 'ts' && (ch === "'" || ch === '`'))) {
      st.inString = ch;
      sawCode = true;
      lastCodeChar = ch;
      i++;
      continue;
    }
    if (!/\s/.test(ch)) {
      sawCode = true;
      lastCodeChar = ch;
    }
    if (st.brace === 0 && st.paren === 0 && st.bracket === 0) {
      if (ch === '{') {
        const hdr = topHeaderBuf.trim();
        st.inClassOrImpl =
          lang === 'ts'
            ? /(?:^|[;}\n])\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:class|interface)\b/.test(hdr)
            : /(?:^|[;}\n])\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:unsafe\s+)?(?:impl|trait)\b/.test(hdr);
        topHeaderBuf = '';
      } else if (ch === ';') {
        topHeaderBuf = '';
      } else {
        topHeaderBuf += ch;
        if (topHeaderBuf.length > 400) topHeaderBuf = topHeaderBuf.slice(-300);
      }
    }
    if (ch === '{') st.brace++;
    else if (ch === '}') {
      if (st.brace === 0) st.underflow = true;
      st.brace = Math.max(0, st.brace - 1);
      if (st.brace === 0) st.inClassOrImpl = false;
    } else if (ch === '(') st.paren++;
    else if (ch === ')') {
      if (st.paren === 0) st.underflow = true;
      st.paren = Math.max(0, st.paren - 1);
    } else if (ch === '[') st.bracket++;
    else if (ch === ']') {
      if (st.bracket === 0) st.underflow = true;
      st.bracket = Math.max(0, st.bracket - 1);
    }
    i++;
  }
  return { state: st, sawCode, lastCodeChar, inClassOrImpl: st.inClassOrImpl };
}

export function isBalancedDelimiters(text: string, lang: 'ts' | 'rust'): boolean {
  const { state } = advanceDelimiterState(text, lang);
  return (
    state.brace === 0 &&
    state.paren === 0 &&
    state.bracket === 0 &&
    !state.inBlockComment &&
    state.inString === null &&
    (state.tplStack?.length ?? 0) === 0 &&
    !state.underflow
  );
}

/** A pure addition can move on its own only when it opens and closes its own delimiters and does not continue the line above. */
function isSelfContainedAddition(text: string, lang: 'ts' | 'rust'): boolean {
  if (!isBalancedDelimiters(text, lang)) return false;
  return !/^[.|&?:)\]},=]/.test(stripCodeComments(text, lang).trimStart());
}

function stripStringsForIdents(cleanCode: string, lang: 'ts' | 'rust'): string {
  const out: string[] = [];
  let i = 0;
  const n = cleanCode.length;
  while (i < n) {
    const ch = cleanCode[i]!;
    if (ch === '"' || (lang === 'ts' && ch === "'")) {
      out.push(' ');
      i++;
      while (i < n) {
        if (cleanCode[i] === '\\' && i + 1 < n) i += 2;
        else if (cleanCode[i] === ch) {
          i++;
          break;
        } else i++;
      }
      continue;
    }
    if (lang === 'ts' && ch === '`') {
      out.push(' ');
      i++;
      while (i < n) {
        if (cleanCode[i] === '\\' && i + 1 < n) i += 2;
        else if (cleanCode[i] === '`') {
          i++;
          break;
        } else if (cleanCode[i] === '$' && cleanCode[i + 1] === '{') {
          i += 2;
          let depth = 1;
          const exprStart = i;
          while (i < n && depth > 0) {
            if (cleanCode[i] === '{') depth++;
            else if (cleanCode[i] === '}') depth--;
            if (depth > 0) i++;
          }
          out.push(' ', stripStringsForIdents(cleanCode.slice(exprStart, i), lang), ' ');
          if (i < n && cleanCode[i] === '}') i++;
        } else i++;
      }
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join('');
}

export function extractReferencedIdents(code: string, lang: 'ts' | 'rust'): Set<string> {
  const clean = stripStringsForIdents(stripCodeComments(code, lang), lang);
  const idents = new Set<string>();
  for (const m of clean.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
    const w = m[1]!;
    if (!KEYWORDS.has(w)) idents.add(w);
  }
  return idents;
}

function extractDeclaredName(code: string, lang: 'ts' | 'rust', atTopLevel: boolean): string | undefined {
  const clean = stripCodeComments(code, lang)
    .replace(/^(?:@[A-Za-z_$][A-Za-z0-9_$.]*(?:\([^)]*\))?\s*)+/, '')
    .replace(/^(?:#\[[^\]]*\]\s*)+/, '')
    .trim();
  if (!clean) return undefined;
  if (lang === 'rust') {
    const rm = /^(?:pub(?:\s*\([^)]*\))?\s+)?(?:(?:async|unsafe|const)\s+)*(?:fn|struct|enum|trait|type|const|static|mod)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(clean);
    return rm?.[1];
  }
  if (atTopLevel) {
    const tm = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:(?:async\s+)?function\*?|abstract\s+class|class|interface|type|const\s+enum|enum|namespace|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(clean);
    return tm?.[1];
  }
  const stripped = clean
    .replace(/^(?:(?:public|protected|private|readonly|static|abstract|override|declare|async|get|set)\s+)+/, '')
    .replace(/^\*\s*/, '')
    .trim();
  const mm = /^([A-Za-z_$][A-Za-z0-9_$]*)\s*\??\s*[:(<={]/.exec(stripped);
  if (mm && !KEYWORDS.has(mm[1]!)) return mm[1]!;
  return undefined;
}

function classifyImportSnippet(
  code: string,
  lang: 'ts' | 'rust',
  filePath: string,
  treePaths: ReadonlySet<string>,
): { isImport: boolean; importTarget: string | null; boundNames: string[]; isSideEffectImport: boolean } {
  const clean = stripCodeComments(code, lang).trim();
  if (lang === 'ts' && /^import\b/.test(clean) && !/^import\s*\(/.test(clean)) {
    const parsed = extractTsNamedImports(clean);
    if (parsed.length === 1 && !parsed[0]!.isReExport) {
      const imp = parsed[0]!;
      const boundNames: string[] = [];
      for (const b of imp.bindings) boundNames.push(b.localName);
      if (imp.isDefault && imp.defaultLocal) boundNames.push(imp.defaultLocal);
      if (imp.isNamespace && imp.namespaceAlias) boundNames.push(imp.namespaceAlias);
      return {
        isImport: true,
        importTarget: resolveTsSpecifier(filePath, imp.specifier, treePaths),
        boundNames,
        isSideEffectImport: boundNames.length === 0,
      };
    }
    if (/^import\s+['"][^'"]+['"]\s*;?$/.test(clean)) {
      return { isImport: true, importTarget: null, boundNames: [], isSideEffectImport: true };
    }
  }
  return { isImport: false, importTarget: null, boundNames: [], isSideEffectImport: false };
}

function nextNonEmptyTrimmed(lines: readonly string[], fromIdx: number): string {
  for (let i = fromIdx; i < lines.length; i++) {
    const t = lines[i]!.trim();
    if (t && !t.startsWith('//') && !t.startsWith('/*') && !t.startsWith('*')) return t;
  }
  return '';
}

function isLineSplitBoundary(
  bufText: string,
  lastCodeChar: string,
  nextLineTrimmed: string,
  atTopLevel: boolean,
  lang: 'ts' | 'rust',
): boolean {
  if (lastCodeChar === ';') return true;
  if (
    lastCodeChar === '}' &&
    !/^(?:from\b|\{|;|,|\)|\]|else\b|catch\b|finally\b|while\b|as\b|satisfies\b)/.test(nextLineTrimmed)
  ) {
    return true;
  }
  if (lang === 'ts' && atTopLevel) {
    const clean = stripCodeComments(bufText, 'ts').trim();
    if (/^import\b[\s\S]+\bfrom\s+['"][^'"]+['"]\s*$/.test(clean)) return true;
    if (/^import\s+['"][^'"]+['"]\s*$/.test(clean)) return true;
  }
  if (!nextLineTrimmed) return false;
  if (/^[.?:|&=({[}\]\),;]|^(?:extends|implements|where)\b/.test(nextLineTrimmed)) return false;
  if (/[=,({[<.|&?:+\-*/\\]$/.test(lastCodeChar)) return false;
  return false;
}

export function splitCodeChunkIntoAtomicTexts(
  chunk: string,
  atTopLevel: boolean,
  lang: 'ts' | 'rust',
): string[] {
  const lines = splitLinesPreserveEol(chunk);
  if (lines.length === 0) return [];
  const items: string[] = [];
  let buf: string[] = [];
  let st: DelimiterState = { brace: 0, paren: 0, bracket: 0, inBlockComment: false, inString: null, inClassOrImpl: false };
  let hasCode = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    buf.push(line);
    const step = advanceDelimiterState(line, lang, st);
    st = step.state;
    if (step.sawCode) hasCode = true;
    if (
      hasCode &&
      st.brace === 0 &&
      st.paren === 0 &&
      st.bracket === 0 &&
      !st.inBlockComment &&
      st.inString === null
    ) {
      const joined = buf.join('');
      const nextTrim = nextNonEmptyTrimmed(lines, i + 1);
      if (isLineSplitBoundary(joined, step.lastCodeChar, nextTrim, atTopLevel, lang)) {
        items.push(joined);
        buf = [];
        hasCode = false;
      }
    }
  }
  if (buf.length > 0) {
    const tail = buf.join('');
    if (items.length > 0 && !hasCode) items[items.length - 1] += tail;
    else items.push(tail);
  }
  return items;
}

function makeEditItem(
  id: number,
  oldText: string,
  newText: string,
  atTopLevel: boolean,
  lang: 'ts' | 'rust',
  filePath: string,
  treePaths: ReadonlySet<string>,
  peelableByStructure: boolean,
  isShell = false,
  start?: { brace: number; inClass: boolean },
): AtomicEditItem {
  const imp = atTopLevel && oldText === '' ? classifyImportSnippet(newText, lang, filePath, treePaths) : {
    isImport: false,
    importTarget: null,
    boundNames: [],
    isSideEffectImport: false,
  };
  const declaredName = imp.isImport ? undefined : extractDeclaredName(newText, lang, atTopLevel);
  return {
    id,
    oldText,
    newText,
    ...imp,
    declaredName,
    referencedIdents: imp.isImport ? new Set() : extractReferencedIdents(newText, lang),
    lines: Math.max(countTextLines(newText), countTextLines(oldText)),
    peelableByStructure: peelableByStructure && (isShell || oldText !== '' || isSelfContainedAddition(newText, lang)),
    ...(isShell ? { isShell: true } : {}),
    atTopLevel,
    startBrace: start?.brace ?? (atTopLevel ? 0 : 1),
    startInClass: start?.inClass ?? !atTopLevel,
  };
}

export function collectDeclaredNames(
  text: string,
  lang: 'ts' | 'rust',
  startBrace = 0,
  startInClass = false,
  topLevelOnly = false,
): string[] {
  const names: string[] = [];
  let st: DelimiterState = { brace: startBrace, paren: 0, bracket: 0, inBlockComment: false, inString: null, inClassOrImpl: startInClass };
  for (const line of splitLinesPreserveEol(text)) {
    const atTop = st.brace === 0;
    const atMember = st.brace === 1 && st.inClassOrImpl;
    if ((atTop || (atMember && !topLevelOnly)) && st.paren === 0 && st.bracket === 0 && !st.inBlockComment && st.inString === null) {
      const name = extractDeclaredName(line, lang, atTop);
      if (name) names.push(name);
    }
    st = advanceDelimiterState(line, lang, st).state;
  }
  return names;
}

function decomposeNewFile(
  trunkText: string,
  lang: 'ts' | 'rust',
  filePath: string,
  treePaths: ReadonlySet<string>,
): DecomposedFile | null {
  const topItems = splitCodeChunkIntoAtomicTexts(trunkText, true, lang);
  if (topItems.length === 0 || topItems.join('') !== trunkText) return null;
  const segments: FileSegment[] = [];
  const edits: AtomicEditItem[] = [];
  let nextId = 1;

  const nonImports = topItems.filter((t) => !classifyImportSnippet(t, lang, filePath, treePaths).isImport);
  if (nonImports.length === 1) {
    const only = nonImports[0]!;
    const openIdx = only.indexOf('{');
    const closeIdx = only.lastIndexOf('}');
    const isContainer =
      lang === 'ts'
        ? /(?:class|interface)\b/.test(only.slice(0, Math.max(0, openIdx)))
        : /(?:impl|trait)\b/.test(only.slice(0, Math.max(0, openIdx)));
    if (isContainer && openIdx > 0 && closeIdx > openIdx) {
      const nlAfterOpen = only.indexOf('\n', openIdx);
      if (nlAfterOpen > openIdx && nlAfterOpen < closeIdx) {
        const header = only.slice(0, nlAfterOpen + 1);
        const body = only.slice(nlAfterOpen + 1, closeIdx);
        const footer = only.slice(closeIdx);
        const bodyItems = splitCodeChunkIntoAtomicTexts(body, false, lang);
        if (bodyItems.length >= 2 && bodyItems.join('') === body) {
          for (const t of topItems) {
            if (t !== only) {
              const ed = makeEditItem(nextId++, '', t, true, lang, filePath, treePaths, true);
              edits.push(ed);
              segments.push({ kind: 'edit', edit: ed });
            } else {
              const hdrEd = makeEditItem(nextId++, '', header, true, lang, filePath, treePaths, false, true);
              edits.push(hdrEd);
              segments.push({ kind: 'edit', edit: hdrEd });
              for (const bt of bodyItems) {
                const ed = makeEditItem(nextId++, '', bt, false, lang, filePath, treePaths, true);
                edits.push(ed);
                segments.push({ kind: 'edit', edit: ed });
              }
              const ftrEd = makeEditItem(nextId++, '', footer, true, lang, filePath, treePaths, false, true);
              edits.push(ftrEd);
              segments.push({ kind: 'edit', edit: ftrEd });
            }
          }
          return { segments, edits, isNewFile: true };
        }
      }
    }
  }

  for (const t of topItems) {
    const ed = makeEditItem(nextId++, '', t, true, lang, filePath, treePaths, true);
    edits.push(ed);
    segments.push({ kind: 'edit', edit: ed });
  }
  return { segments, edits, isNewFile: true };
}

export function decomposeFileEdits(
  baseText: string,
  trunkText: string,
  isNewFile: boolean,
  lang: 'ts' | 'rust',
  filePath: string,
  treePaths: ReadonlySet<string>,
): DecomposedFile | null {
  if (isNewFile) return decomposeNewFile(trunkText, lang, filePath, treePaths);
  const raw = diffLines(baseText, trunkText);
  const segments: FileSegment[] = [];
  const edits: AtomicEditItem[] = [];
  let nextId = 1;
  let baseState: DelimiterState = { brace: 0, paren: 0, bracket: 0, inBlockComment: false, inString: null, inClassOrImpl: false };
  let inClassOrImpl = false;

  let i = 0;
  while (i < raw.length) {
    const cur = raw[i]!;
    if (!cur.added && !cur.removed) {
      segments.push({ kind: 'anchor', text: cur.value });
      const step = advanceDelimiterState(cur.value, lang, baseState);
      baseState = step.state;
      inClassOrImpl = step.inClassOrImpl;
      i++;
      continue;
    }
    let oldText = '';
    let newText = '';
    while (i < raw.length && (raw[i]!.added || raw[i]!.removed)) {
      if (raw[i]!.removed) oldText += raw[i]!.value;
      if (raw[i]!.added) newText += raw[i]!.value;
      i++;
    }
    const atTopLevel = baseState.brace === 0;
    const startCtx = { brace: baseState.brace, inClass: inClassOrImpl };
    const canSplitHere =
      baseState.paren === 0 &&
      baseState.bracket === 0 &&
      !baseState.inBlockComment &&
      baseState.inString === null &&
      (atTopLevel || (baseState.brace === 1 && inClassOrImpl));

    if (oldText) {
      const step = advanceDelimiterState(oldText, lang, baseState);
      baseState = step.state;
      inClassOrImpl = step.inClassOrImpl;
    }

    if (canSplitHere && oldText === '' && newText !== '') {
      const chunks = splitCodeChunkIntoAtomicTexts(newText, atTopLevel, lang);
      if (chunks.length > 0 && chunks.join('') === newText) {
        for (const ch of chunks) {
          const ed = makeEditItem(nextId++, '', ch, atTopLevel, lang, filePath, treePaths, true);
          edits.push(ed);
          segments.push({ kind: 'edit', edit: ed });
        }
        continue;
      }
    } else if (canSplitHere && oldText !== '' && newText !== '' && isBalancedDelimiters(oldText, lang)) {
      const chunks = splitCodeChunkIntoAtomicTexts(newText, atTopLevel, lang);
      if (chunks.length >= 2 && chunks.join('') === newText) {
        const oldName = extractDeclaredName(oldText, lang, atTopLevel);
        const firstName = extractDeclaredName(chunks[0]!, lang, atTopLevel);
        const lastName = extractDeclaredName(chunks[chunks.length - 1]!, lang, atTopLevel);
        if (oldName && firstName === oldName && lastName !== oldName) {
          const rep = makeEditItem(nextId++, oldText, chunks[0]!, atTopLevel, lang, filePath, treePaths, false, false, startCtx);
          edits.push(rep);
          segments.push({ kind: 'edit', edit: rep });
          for (let k = 1; k < chunks.length; k++) {
            const ed = makeEditItem(nextId++, '', chunks[k]!, atTopLevel, lang, filePath, treePaths, true);
            edits.push(ed);
            segments.push({ kind: 'edit', edit: ed });
          }
          continue;
        }
        if (oldName && lastName === oldName && firstName !== oldName) {
          for (let k = 0; k < chunks.length - 1; k++) {
            const ed = makeEditItem(nextId++, '', chunks[k]!, atTopLevel, lang, filePath, treePaths, true);
            edits.push(ed);
            segments.push({ kind: 'edit', edit: ed });
          }
          const rep = makeEditItem(nextId++, oldText, chunks[chunks.length - 1]!, atTopLevel, lang, filePath, treePaths, false, false, startCtx);
          edits.push(rep);
          segments.push({ kind: 'edit', edit: rep });
          continue;
        }
      }
    }
    const ed = makeEditItem(nextId++, oldText, newText, atTopLevel, lang, filePath, treePaths, false, false, startCtx);
    edits.push(ed);
    segments.push({ kind: 'edit', edit: ed });
  }
  return { segments, edits, isNewFile: false };
}

export function renderDecomposedFile(decomposed: DecomposedFile, includedEditIds: ReadonlySet<number>): string {
  const parts: string[] = [];
  for (const seg of decomposed.segments) {
    if (seg.kind === 'anchor') parts.push(seg.text);
    else parts.push(includedEditIds.has(seg.edit.id) ? seg.edit.newText : seg.edit.oldText);
  }
  return parts.join('');
}

export function measureDiffPartLines(prevText: string, nextText: string, lineMode: LineCountMode): number {
  let added = 0;
  let deleted = 0;
  for (const ch of diffLines(prevText, nextText)) {
    const n = countTextLines(ch.value);
    if (ch.added) added += n;
    else if (ch.removed) deleted += n;
  }
  return lineMode === 'added' ? added : added + deleted;
}

export function buildGitUnifiedPatch(
  filePath: string,
  isNewFile: boolean,
  prevText: string,
  nextText: string,
  modes?: { oldMode?: string; newMode?: string },
): string {
  const oldLabel = isNewFile ? '/dev/null' : 'a/' + filePath;
  const newLabel = 'b/' + filePath;
  const raw = createTwoFilesPatch(oldLabel, newLabel, prevText, nextText, undefined, undefined, { context: 3 });
  const eqEnd = raw.indexOf('\n');
  const body = raw.startsWith('===') && eqEnd >= 0 ? raw.slice(eqEnd + 1) : raw;
  const newMode = modes?.newMode === '100755' ? '100755' : '100644';
  const oldMode = modes?.oldMode === '100755' || modes?.oldMode === '100644' ? modes.oldMode : undefined;
  const modeLines = isNewFile
    ? `new file mode ${newMode}\n`
    : oldMode && oldMode !== newMode
      ? `old mode ${oldMode}\nnew mode ${newMode}\n`
      : '';
  return `diff --git a/${filePath} b/${filePath}\n${modeLines}${body}`;
}

export function computeGitBlobOid(text: string, oidLength: number): string | undefined {
  const alg = oidLength === 40 ? 'sha1' : oidLength === 64 ? 'sha256' : null;
  if (!alg) return undefined;
  const body = Buffer.from(text, 'utf8');
  return crypto.createHash(alg).update(`blob ${body.length}\0`).update(body).digest('hex');
}

export function parsePatchRanges(patch: string): Array<{ start_line: number; end_line: number }> {
  const ranges: Array<{ start_line: number; end_line: number }> = [];
  for (const line of patch.split(/\r?\n/)) {
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!m) continue;
    const start = Number.parseInt(m[1]!, 10);
    const count = m[2] !== undefined ? Number.parseInt(m[2]!, 10) : 1;
    ranges.push({ start_line: start, end_line: count > 0 ? start + count - 1 : start });
  }
  return ranges;
}

/**
 * A declaration that moves inside a file is removed by one edit and re-added by another. Landing only one of the two
 * leaves the name missing or declared twice, so each edit maps to the edits it must land with.
 */
export function findMovedDeclarationEdits(edits: readonly AtomicEditItem[]): Map<number, Set<number>> {
  const topNames = (ed: AtomicEditItem, text: string) => (text ? collectDeclaredNames(text, 'ts', ed.startBrace, ed.startInClass, true) : []);
  const addedBy = new Map<string, number[]>();
  const addedNamesOf = new Map<number, Set<string>>();
  for (const ed of edits) {
    if (ed.isImport) continue;
    const added = new Set(topNames(ed, ed.newText));
    addedNamesOf.set(ed.id, added);
    for (const name of added) addedBy.set(name, [...(addedBy.get(name) ?? []), ed.id]);
  }
  const mates = new Map<number, Set<number>>();
  const link = (a: number, b: number) => mates.set(a, (mates.get(a) ?? new Set()).add(b));
  for (const ed of edits) {
    if (ed.isImport || !ed.oldText) continue;
    for (const name of topNames(ed, ed.oldText)) {
      if (addedNamesOf.get(ed.id)?.has(name)) continue;
      for (const adder of addedBy.get(name) ?? []) {
        if (adder === ed.id) continue;
        link(ed.id, adder);
        link(adder, ed.id);
      }
    }
  }
  return mates;
}

export function buildIntraFileDepsAndPropagate(
  baseClean: string,
  edits: readonly AtomicEditItem[],
  coupled: Set<number>,
): Map<number, Set<number>> {
  const baseIdents = new Set<string>();
  for (const m of baseClean.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) baseIdents.add(m[1]!);

  const declaredByEdit = new Map<string, number[]>();
  for (const ed of edits) {
    if (ed.isImport || ed.isShell || !ed.declaredName || baseIdents.has(ed.declaredName)) continue;
    const arr = declaredByEdit.get(ed.declaredName) ?? [];
    arr.push(ed.id);
    declaredByEdit.set(ed.declaredName, arr);
  }

  const intraDeps = new Map<number, Set<number>>();
  const reverseIntra = new Map<number, Set<number>>();
  for (const ed of edits) {
    if (ed.isImport || ed.isShell) continue;
    const deps = new Set<number>();
    for (const ident of ed.referencedIdents) {
      for (const defId of declaredByEdit.get(ident) ?? []) {
        if (defId === ed.id) continue;
        deps.add(defId);
        let rev = reverseIntra.get(defId);
        if (!rev) {
          rev = new Set();
          reverseIntra.set(defId, rev);
        }
        rev.add(ed.id);
      }
    }
    intraDeps.set(ed.id, deps);
  }

  for (const ids of findMovedDeclarationEdits(edits).values()) for (const id of ids) coupled.add(id);

  const queue = [...coupled];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const dependent of reverseIntra.get(cur) ?? []) {
      if (!coupled.has(dependent)) {
        coupled.add(dependent);
        queue.push(dependent);
      }
    }
  }
  return intraDeps;
}

export function collectImportLocalNamesForFiles(
  cleanSource: string,
  filePath: string,
  targetFiles: ReadonlySet<string>,
  treePaths: ReadonlySet<string>,
): Map<string, { target: string; imported: string; localName: string; isNamespace: boolean }> {
  const out = new Map<string, { target: string; imported: string; localName: string; isNamespace: boolean }>();
  for (const imp of extractTsNamedImports(cleanSource)) {
    if (imp.isReExport) continue;
    const target = resolveTsSpecifier(filePath, imp.specifier, treePaths);
    if (!target || !targetFiles.has(target)) continue;
    for (const b of imp.bindings) {
      out.set(b.localName, { target, imported: b.imported, localName: b.localName, isNamespace: false });
    }
    if (imp.isDefault && imp.defaultLocal) {
      out.set(imp.defaultLocal, { target, imported: 'default', localName: imp.defaultLocal, isNamespace: false });
    }
    if (imp.isNamespace && imp.namespaceAlias) {
      out.set(imp.namespaceAlias, { target, imported: '*', localName: imp.namespaceAlias, isNamespace: true });
    }
  }
  return out;
}
