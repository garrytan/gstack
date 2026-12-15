/**
 * Strictly-linear ESM import binding extractor for `qunit` and `ember-qunit`.
 *
 * Uses Bun.Transpiler (`scanImports` fast-path gate + `transformSync` with
 * `trimUnusedImports: false` to normalize TS type-only imports, BOM, ES2022
 * quoted export names, Unicode escapes, and whitespace) paired with a
 * single-pass O(N) lexical ESM import scanner that ignores strings, template
 * literals, comments, regexes, re-exports, and nested blocks — and serves as
 * the exact same fallback when a file contains a later syntax error.
 */
export interface QUnitImportNames {
  skipNames: Set<string>;
  onlyNames: Set<string>;
  todoNames: Set<string>;
  nsNames: Set<string>;
  moduleNames: Set<string>;
  testNames: Set<string>;
}

export function emptyQUnitImportNames(): QUnitImportNames {
  return {
    skipNames: new Set(),
    onlyNames: new Set(),
    todoNames: new Set(),
    nsNames: new Set(),
    moduleNames: new Set(),
    testNames: new Set(),
  };
}

type Loader = 'js' | 'jsx' | 'ts' | 'tsx';
const TRANSPILERS: Partial<Record<Loader, Bun.Transpiler>> = {};
function getTranspiler(loader: Loader): Bun.Transpiler {
  return (TRANSPILERS[loader] ??= new Bun.Transpiler({ loader, trimUnusedImports: false }));
}

function loadersForFile(file: string): readonly Loader[] {
  if (/\.tsx$/i.test(file)) return ['tsx'];
  if (/\.jsx$/i.test(file)) return ['jsx'];
  if (/\.[cm]?ts$/i.test(file)) return ['ts'];
  return ['js', 'jsx'];
}

const isQUnitModule = (spec: string): boolean => spec === 'qunit' || spec === 'ember-qunit';

type Tok = { kind: 'id' | 'str' | 'punct' | 'other'; value: string; inTemplate: boolean };

const ID_START = /[\p{ID_Start}$_]/u;
const ID_CONT = /[\p{ID_Continue}$]/u;
const REGEX_AFTER_PUNCT = '(,=:[!&|?{};+-*%<>~^';
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'yield', 'await', 'export', 'default']);
const CONTROL_HEADER_WORDS = new Set(['if', 'while', 'for', 'with']);

function decodeEscape(src: string, i: number): { ch: string; next: number } {
  const c = src[i + 1];
  if (c === undefined) return { ch: '', next: i + 1 };
  if (c === '\r') return { ch: '', next: src[i + 2] === '\n' ? i + 3 : i + 2 };
  if (c === '\n' || c === '\u2028' || c === '\u2029') return { ch: '', next: i + 2 };
  if (c === 'x') {
    const hex = src.slice(i + 2, i + 4);
    if (/^[0-9a-fA-F]{2}$/.test(hex)) return { ch: String.fromCharCode(parseInt(hex, 16)), next: i + 4 };
  }
  if (c === 'u') {
    if (src[i + 2] === '{') {
      // Strictly linear: scan only hex digits (no unbounded indexOf on malformed \u{ sequences).
      let end = i + 3;
      while (end < src.length && /[0-9a-fA-F]/.test(src[end]!)) end++;
      if (end > i + 3 && end < src.length && src[end] === '}') {
        const cp = parseInt(src.slice(i + 3, end), 16);
        if (cp <= 0x10ffff) return { ch: String.fromCodePoint(cp), next: end + 1 };
      }
    } else {
      const hex = src.slice(i + 2, i + 6);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) return { ch: String.fromCharCode(parseInt(hex, 16)), next: i + 6 };
    }
  }
  const simple: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '0': '\0', "'": "'", '"': '"', '\\': '\\' };
  return { ch: simple[c] ?? c, next: i + 2 };
}

class JsLexer {
  private pos = 0;
  private buffered: Tok | null = null;
  private lastLexed: Tok | null = null;
  private exprBraceDepth = 0;
  private templateStack: number[] = [];
  private parenStack: boolean[] = [];
  private awaitingHeaderParen = false;
  private afterDot = false;
  private lastClosedControlHeader = false;
  constructor(private readonly src: string) {
    if (src.charCodeAt(0) === 0xfeff) this.pos = 1;
    if (src.startsWith('#!', this.pos)) {
      const nl = src.indexOf('\n', this.pos);
      this.pos = nl < 0 ? src.length : nl + 1;
    }
  }

  peek(): Tok | null {
    if (this.buffered === null) this.buffered = this.scanOne();
    return this.buffered;
  }

  next(): Tok | null {
    const t = this.peek();
    this.buffered = null;
    return t;
  }

  private canStartRegex(): boolean {
    const prev = this.lastLexed;
    if (!prev) return true;
    if (prev.kind === 'punct') {
      if (prev.value === ')') return this.lastClosedControlHeader;
      return REGEX_AFTER_PUNCT.includes(prev.value) || prev.value === '${';
    }
    if (prev.kind === 'id') return REGEX_AFTER_WORD.has(prev.value);
    return false;
  }

  /** Scan template text until closing ` or ${ so expressions inside ${...} use scanOne() directly (handling regexes, nested templates, and strings uniformly). */
  private scanTemplateChunk(isHead: boolean): Tok {
    const s = this.src;
    const n = s.length;
    if (isHead) this.pos++; // opening `
    while (this.pos < n) {
      const ch = s[this.pos]!;
      if (ch === '\\') { this.pos += 2; continue; }
      if (ch === '`') {
        this.pos++;
        return { kind: 'other', value: '`', inTemplate: this.templateStack.length > 0 };
      }
      if (ch === '$' && s[this.pos + 1] === '{') {
        this.pos += 2;
        this.templateStack.push(this.exprBraceDepth);
        this.exprBraceDepth++;
        return { kind: 'punct', value: '${', inTemplate: true };
      }
      this.pos++;
    }
    return { kind: 'other', value: '`', inTemplate: this.templateStack.length > 0 };
  }

  private readString(quote: string): string {
    const s = this.src;
    const n = s.length;
    let out = '';
    this.pos++; // opening quote
    while (this.pos < n) {
      const ch = s[this.pos]!;
      if (ch === quote) { this.pos++; break; }
      if (ch === '\n' || ch === '\r') break;
      if (ch === '\\') {
        const dec = decodeEscape(s, this.pos);
        out += dec.ch;
        this.pos = dec.next;
      } else {
        out += ch;
        this.pos++;
      }
    }
    return out;
  }

  private readIdent(): string {
    const s = this.src;
    const n = s.length;
    let out = '';
    while (this.pos < n) {
      if (s[this.pos] === '\\' && s[this.pos + 1] === 'u') {
        const dec = decodeEscape(s, this.pos);
        if (dec.next === this.pos + 2) break;
        out += dec.ch;
        this.pos = dec.next;
        continue;
      }
      const cp = s.codePointAt(this.pos)!;
      const ch = String.fromCodePoint(cp);
      if (out.length === 0 ? !ID_START.test(ch) : !ID_CONT.test(ch)) break;
      out += ch;
      this.pos += ch.length;
    }
    return out;
  }

  private scanOne(): Tok | null {
    const s = this.src;
    const n = s.length;
    while (this.pos < n) {
      const ch = s[this.pos]!;
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v' || ch === '\u00a0' || ch === '\ufeff') {
        this.pos++;
        continue;
      }
      if (ch === '/' && s[this.pos + 1] === '/') {
        const nl = s.indexOf('\n', this.pos + 2);
        this.pos = nl < 0 ? n : nl + 1;
        continue;
      }
      if (ch === '/' && s[this.pos + 1] === '*') {
        const end = s.indexOf('*/', this.pos + 2);
        this.pos = end < 0 ? n : end + 2;
        continue;
      }
      const inTemplate = this.templateStack.length > 0;
      let tok: Tok;
      if (ch === "'" || ch === '"') {
        tok = { kind: 'str', value: this.readString(ch), inTemplate };
        this.awaitingHeaderParen = false;
      } else if (ch === '`') {
        tok = this.scanTemplateChunk(true);
        this.awaitingHeaderParen = false;
      } else if (ch === '/' && this.canStartRegex()) {
        this.pos++;
        let inClass = false;
        while (this.pos < n && s[this.pos] !== '\n' && (inClass || s[this.pos] !== '/')) {
          if (s[this.pos] === '\\') this.pos += 2;
          else {
            if (s[this.pos] === '[') inClass = true;
            else if (s[this.pos] === ']') inClass = false;
            this.pos++;
          }
        }
        if (this.pos < n && s[this.pos] === '/') this.pos++;
        while (this.pos < n && /[a-z]/i.test(s[this.pos]!)) this.pos++;
        tok = { kind: 'other', value: '/', inTemplate };
        this.awaitingHeaderParen = false;
      } else if ((ch === '\\' && s[this.pos + 1] === 'u') || ID_START.test(String.fromCodePoint(s.codePointAt(this.pos)!))) {
        const id = this.readIdent();
        if (id) {
          tok = { kind: 'id', value: id, inTemplate };
          if (!this.afterDot && CONTROL_HEADER_WORDS.has(id)) this.awaitingHeaderParen = true;
          else if (!(this.awaitingHeaderParen && id === 'await')) this.awaitingHeaderParen = false;
        } else {
          tok = { kind: 'punct', value: s[this.pos++]!, inTemplate };
          this.awaitingHeaderParen = false;
        }
      } else if ((ch === '+' && s[this.pos + 1] === '+') || (ch === '-' && s[this.pos + 1] === '-')) {
        this.pos += 2;
        tok = { kind: 'other', value: ch + ch, inTemplate };
        this.awaitingHeaderParen = false;
      } else if (ch === '{') {
        this.pos++;
        this.exprBraceDepth++;
        tok = { kind: 'punct', value: '{', inTemplate };
        this.awaitingHeaderParen = false;
      } else if (ch === '}') {
        this.pos++;
        if (this.exprBraceDepth > 0) this.exprBraceDepth--;
        this.awaitingHeaderParen = false;
        if (this.templateStack.length > 0 && this.exprBraceDepth === this.templateStack[this.templateStack.length - 1]) {
          this.templateStack.pop();
          tok = this.scanTemplateChunk(false);
        } else {
          tok = { kind: 'punct', value: '}', inTemplate: this.templateStack.length > 0 };
        }
      } else if (ch === '(') {
        this.pos++;
        this.parenStack.push(this.awaitingHeaderParen);
        this.awaitingHeaderParen = false;
        tok = { kind: 'punct', value: '(', inTemplate };
      } else if (ch === ')') {
        this.pos++;
        this.lastClosedControlHeader = this.parenStack.pop() ?? false;
        this.awaitingHeaderParen = false;
        tok = { kind: 'punct', value: ')', inTemplate };
      } else {
        this.pos++;
        tok = { kind: 'punct', value: ch, inTemplate };
        this.awaitingHeaderParen = false;
      }
      this.afterDot = tok.kind === 'punct' && tok.value === '.';
      this.lastLexed = tok;
      return tok;
    }
    return null;
  }
}

function recordNamedBinding(out: QUnitImportNames, orig: string, local: string): void {
  if (orig === 'skip') out.skipNames.add(local);
  else if (orig === 'only') out.onlyNames.add(local);
  else if (orig === 'todo') out.todoNames.add(local);
  else if (orig === 'module') out.moduleNames.add(local);
  else if (orig === 'test') out.testNames.add(local);
  else if (orig === 'default') out.nsNames.add(local);
}

function parseImportDeclaration(lex: JsLexer, out: QUnitImportNames): boolean {
  const first = lex.peek();
  if (!first || (first.kind === 'punct' && (first.value === '(' || first.value === '.'))) return false;
  if (first.kind === 'str') {
    const spec = lex.next()!.value;
    return isQUnitModule(spec);
  }

  let defaultName: string | null = null;
  let nsName: string | null = null;
  const named: Array<[string, string]> = [];

  if (first.kind === 'id') {
    lex.next();
    const afterFirst = lex.peek();
    if (first.value === 'type' && !(afterFirst && ((afterFirst.kind === 'id' && afterFirst.value === 'from') || (afterFirst.kind === 'punct' && afterFirst.value === ',')))) {
      return false; // TypeScript `import type ...`
    }
    defaultName = first.value;
    if (afterFirst?.kind === 'punct' && afterFirst.value === ',') {
      lex.next();
    } else if (!(afterFirst?.kind === 'id' && afterFirst.value === 'from')) {
      return false;
    }
  }

  const clause = lex.peek();
  if (clause?.kind === 'punct' && clause.value === '*') {
    lex.next();
    if (lex.peek()?.kind !== 'id' || lex.peek()!.value !== 'as') return false;
    lex.next();
    const local = lex.peek();
    if (local?.kind !== 'id') return false;
    nsName = lex.next()!.value;
  } else if (clause?.kind === 'punct' && clause.value === '{') {
    lex.next();
    while (true) {
      const t = lex.peek();
      if (!t) return false;
      if (t.kind === 'punct' && t.value === '}') { lex.next(); break; }
      if (t.kind === 'punct' && t.value === ',') { lex.next(); continue; }
      if ((t.kind === 'id' && t.value === 'import') || (t.kind === 'punct' && (t.value === ';' || t.value === '{'))) return false;
      if (t.kind !== 'id' && t.kind !== 'str') return false;
      const spec1 = lex.next()!;
      const t2 = lex.peek();
      if (spec1.kind === 'id' && spec1.value === 'type' && t2 && (t2.kind === 'str' || (t2.kind === 'id' && t2.value !== 'as'))) {
        lex.next(); // inline `type <name>`
        if (lex.peek()?.kind === 'id' && lex.peek()!.value === 'as') {
          lex.next();
          if (lex.peek()?.kind === 'id') lex.next();
        }
        if (lex.peek()?.kind === 'punct' && lex.peek()!.value === ',') lex.next();
        continue;
      }
      let local: string;
      if (t2?.kind === 'id' && t2.value === 'as') {
        lex.next();
        const alias = lex.peek();
        if (alias?.kind !== 'id') return false;
        local = lex.next()!.value;
      } else if (spec1.kind === 'id') {
        local = spec1.value;
      } else {
        return false;
      }
      named.push([spec1.value, local]);
      if (lex.peek()?.kind === 'punct' && lex.peek()!.value === ',') lex.next();
    }
  } else if (defaultName === null) {
    return false;
  }

  if (lex.peek()?.kind !== 'id' || lex.peek()!.value !== 'from') return false;
  lex.next();
  const mod = lex.peek();
  if (mod?.kind !== 'str') return false;
  const spec = lex.next()!.value;
  if (!isQUnitModule(spec)) return false;
  if (defaultName) out.nsNames.add(defaultName);
  if (nsName) out.nsNames.add(nsName);
  for (const [orig, local] of named) recordNamedBinding(out, orig, local);
  return true;
}

function scanQUnitImportsInternal(source: string, ignoreBraceDepth: boolean): { names: QUnitImportNames; sawQUnitStmt: boolean } {
  const out = emptyQUnitImportNames();
  const lex = new JsLexer(source);
  let braceDepth = 0;
  let sawQUnitStmt = false;
  let prev: Tok | null = null;
  let tok: Tok | null;
  while ((tok = lex.next()) !== null) {
    if (tok.kind === 'punct') {
      if (!tok.inTemplate) {
        if (tok.value === '{') braceDepth++;
        else if (tok.value === '}' && braceDepth > 0) braceDepth--;
      }
    } else if ((ignoreBraceDepth || braceDepth === 0) && !tok.inTemplate && tok.kind === 'id' && tok.value === 'import' && !(prev?.kind === 'punct' && prev.value === '.')) {
      if (parseImportDeclaration(lex, out)) sawQUnitStmt = true;
    }
    prev = tok;
  }
  return { names: out, sawQUnitStmt };
}

/** Single-pass O(N) lexical ESM import scanner for `qunit` and `ember-qunit`. */
export function scanQUnitImportsLexical(source: string): QUnitImportNames {
  return scanQUnitImportsInternal(source, false).names;
}

/** Extract local ESM bindings imported from `qunit` or `ember-qunit` via Bun.Transpiler + linear lexical pass. */
export function extractQUnitImportNames(source: string, file: string): QUnitImportNames {
  if (!source) return emptyQUnitImportNames();
  for (const loader of loadersForFile(file)) {
    const transpiler = getTranspiler(loader);
    let imports: Array<{ path: string; kind: string }>;
    try {
      imports = transpiler.scanImports(source);
    } catch {
      continue;
    }
    if (!imports.some(i => i.kind === 'import-statement' && isQUnitModule(i.path))) {
      return emptyQUnitImportNames();
    }
    let transformed: string | null = null;
    try {
      transformed = transpiler.transformSync(source);
    } catch {
      transformed = null;
    }
    if (transformed !== null) {
      const r1 = scanQUnitImportsInternal(transformed, false);
      if (r1.sawQUnitStmt) return r1.names;
    }
    const r2 = scanQUnitImportsInternal(source, false);
    if (r2.sawQUnitStmt) return r2.names;
    // scanImports() proved a real qunit/ember-qunit import-statement exists in valid JS/TS: resync across brace depth.
    return scanQUnitImportsInternal(source, true).names;
  }
  return scanQUnitImportsLexical(source);
}

export interface QUnitBindings {
  names: QUnitImportNames;
  skip: RegExp | null;
  only: RegExp | null;
  skipAll: RegExp | null;
  onlyAll: RegExp | null;
  testCall: RegExp | null;
  testNameHead: RegExp | null;
  testNameExtract: RegExp | null;
  emptyTestRe: RegExp | null;
  openEmptyTestRe: RegExp | null;
}

export const EMPTY_QUNIT_BINDINGS: QUnitBindings = {
  names: emptyQUnitImportNames(),
  skip: null, only: null, skipAll: null, onlyAll: null,
  testCall: null, testNameHead: null, testNameExtract: null, emptyTestRe: null, openEmptyTestRe: null,
};

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Compile QUnit binding sets into per-file matcher regexes for diff-guard. */
export function buildQUnitBindings(names: QUnitImportNames): QUnitBindings {
  const { skipNames, onlyNames, todoNames, nsNames, moduleNames, testNames } = names;
  const esc = (set: Set<string>) => [...set].map(escapeRegex).join('|');
  const skipParts: string[] = [];
  const onlyParts: string[] = [];
  const skipOrTodo = new Set([...skipNames, ...todoNames]);
  if (skipOrTodo.size) skipParts.push(String.raw`(?:${esc(skipOrTodo)})\s*(?:\.\s*each\s*)?\(`);
  if (onlyNames.size) onlyParts.push(String.raw`(?:${esc(onlyNames)})\s*(?:\.\s*each\s*)?\(`);
  if (nsNames.size) {
    const ns = esc(nsNames);
    skipParts.push(String.raw`(?:${ns})\s*\.\s*(?:(?:test\s*\.\s*)?(?:skip|todo)(?:\s*\.\s*each)?|module\s*\.\s*(?:skip|todo))\s*\(`);
    onlyParts.push(String.raw`(?:${ns})\s*\.\s*(?:(?:test\s*\.\s*)?only(?:\s*\.\s*each)?|module\s*\.\s*only)\s*\(`);
  }
  if (moduleNames.size) {
    const mod = esc(moduleNames);
    skipParts.push(String.raw`(?:${mod})\s*\.\s*(?:skip|todo)\s*\(`);
    onlyParts.push(String.raw`(?:${mod})\s*\.\s*only\s*\(`);
  }
  if (testNames.size) {
    const tst = esc(testNames);
    skipParts.push(String.raw`(?:${tst})\s*\.\s*(?:skip|todo)(?:\s*\.\s*each)?\s*\(`);
    onlyParts.push(String.raw`(?:${tst})\s*\.\s*only(?:\s*\.\s*each)?\s*\(`);
  }
  const extraNs = new Set([...nsNames].filter(n => n !== 'QUnit'));
  const extraTest = new Set([...testNames].filter(n => n !== 'it' && n !== 'test'));
  const extraDirect = new Set([...skipNames, ...onlyNames, ...todoNames].filter(n => !['it', 'test', 'xit', 'xtest', 'fit'].includes(n) && !extraTest.has(n)));
  const callParts: string[] = [];
  const nameHeads: string[] = [];
  const emptyHeads: string[] = [];
  if (extraNs.size) {
    const ns = esc(extraNs);
    callParts.push(String.raw`(?:${ns})\s*\.\s*(?:test(?:\s*\.\s*(?:each|(?:skip|only|todo)(?:\s*\.\s*each)?))?|(?:skip|only|todo)(?:\s*\.\s*each)?)\s*\(`);
    nameHeads.push(String.raw`(?:${ns})\s*\.\s*test(?:\s*\.\s*each)?`);
    emptyHeads.push(String.raw`(?:${ns})\s*\.\s*test`);
  }
  if (extraTest.size) {
    const tst = esc(extraTest);
    callParts.push(String.raw`(?:${tst})(?:\s*\.\s*(?:each|(?:skip|only|todo)(?:\s*\.\s*each)?))?\s*\(`);
    nameHeads.push(String.raw`(?:${tst})(?:\s*\.\s*each)?`);
    emptyHeads.push(String.raw`(?:${tst})`);
  }
  if (extraDirect.size) {
    callParts.push(String.raw`(?:${esc(extraDirect)})(?:\s*\.\s*each)?\s*\(`);
  }
  const skipSrc = skipParts.length ? String.raw`(?<![.\w$])(?:${skipParts.join('|')})` : null;
  const onlySrc = onlyParts.length ? String.raw`(?<![.\w$])(?:${onlyParts.join('|')})` : null;
  const nameHeadSrc = nameHeads.length ? String.raw`(?<![.\w$])(?:${nameHeads.join('|')})` : null;
  const emptyHeadSrc = emptyHeads.length
    ? String.raw`(?<![.\w$])(?:${emptyHeads.join('|')})\s*\(\s*(?:0|[A-Za-z_$][\w$.]*)\s*,\s*(?:(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>|(?:async\s+)?function\s*\([^)]*\))\s*\{`
    : null;
  return {
    names,
    skip: skipSrc ? new RegExp(skipSrc) : null,
    only: onlySrc ? new RegExp(onlySrc) : null,
    skipAll: skipSrc ? new RegExp(skipSrc, 'g') : null,
    onlyAll: onlySrc ? new RegExp(onlySrc, 'g') : null,
    testCall: callParts.length ? new RegExp(String.raw`(?<![.\w$])(?:${callParts.join('|')})`, 'g') : null,
    testNameHead: nameHeadSrc ? new RegExp(String.raw`${nameHeadSrc}\s*\(`) : null,
    testNameExtract: nameHeadSrc ? new RegExp(nameHeadSrc + /\s*\(\s*(['"`])([^'"`\n]+)\1/.source) : null,
    emptyTestRe: emptyHeadSrc ? new RegExp(emptyHeadSrc + /\s*\}\s*(?:,\s*[^)]*)?\)/.source) : null,
    openEmptyTestRe: emptyHeadSrc ? new RegExp(emptyHeadSrc + /\s*$/.source) : null,
  };
}

/** QUnit bindings present in `after` that were not in `base` (catches alias rebinding and uncommented imports). */
export function diffQUnitBindings(after: QUnitBindings, base: QUnitBindings): QUnitBindings {
  const onlyNew = (a: Set<string>, b: Set<string>) => new Set([...a].filter(x => !b.has(x)));
  return buildQUnitBindings({
    skipNames: onlyNew(after.names.skipNames, base.names.skipNames),
    onlyNames: onlyNew(after.names.onlyNames, base.names.onlyNames),
    todoNames: onlyNew(after.names.todoNames, base.names.todoNames),
    nsNames: onlyNew(after.names.nsNames, base.names.nsNames),
    moduleNames: onlyNew(after.names.moduleNames, base.names.moduleNames),
    testNames: onlyNew(after.names.testNames, base.names.testNames),
  });
}
