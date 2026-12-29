/**
 * Clean-room linear-time parsers for Git INI config (.git/config, .gitmodules,
 * .gitconfig) and TOML (.codex/config.toml).
 *
 * Single-pass character scanners with depth caps, zero regex backtracking,
 * and fail-closed error reporting.
 */
import { isHexString } from './jsonc';

// ---------------------------------------------------------------------------
// Git INI Config Parser
// ---------------------------------------------------------------------------

export interface GitConfigEntry {
  section: string;
  subsection: string | null;
  key: string;
  value: string;
  line: number;
}

export type GitConfigResult =
  | { ok: true; entries: GitConfigEntry[] }
  | { ok: false; error: string; line: number };

interface GitHeaderOk {
  section: string;
  subsection: string | null;
  rest: string;
}

function parseGitSectionHeader(raw: string, lineNum: number): GitHeaderOk | { error: string; line: number } {
  let i = 1;
  let sec = '';
  while (i < raw.length && raw[i] !== ']' && raw[i] !== ' ' && raw[i] !== '\t' && raw[i] !== '"') {
    sec += raw[i++];
  }
  if (!sec) return { error: 'empty section name in git config', line: lineNum };
  let subsection: string | null = null;
  if (raw[i] === ' ' || raw[i] === '\t') {
    while (i < raw.length && (raw[i] === ' ' || raw[i] === '\t')) i++;
    if (raw[i] !== '"') return { error: 'malformed subsection in git config header', line: lineNum };
    i++;
    let sub = '';
    let closed = false;
    while (i < raw.length) {
      const ch = raw[i++]!;
      if (ch === '"') { closed = true; break; }
      if (ch === '\\') {
        if (i >= raw.length) return { error: 'unterminated escape in subsection header', line: lineNum };
        sub += raw[i++]!;
        continue;
      }
      sub += ch;
    }
    if (!closed) return { error: 'unclosed subsection quote in git config header', line: lineNum };
    subsection = sub;
  } else if (sec.includes('.')) {
    const dot = sec.indexOf('.');
    subsection = sec.slice(dot + 1);
    sec = sec.slice(0, dot);
  }
  if (raw[i] !== ']') return { error: 'unclosed section header in git config', line: lineNum };
  i++;
  const secLower = sec.toLowerCase();
  for (let k = 0; k < secLower.length; k++) {
    const c = secLower.charCodeAt(k);
    const valid = (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45;
    if (!valid) return { error: 'invalid character in git config section name', line: lineNum };
  }
  return { section: secLower, subsection, rest: raw.slice(i) };
}

function parseGitValue(rawValue: string, startLine: number): { value: string } | { error: string; line: number } {
  let out = '';
  let inQuote = false;
  let trailingSpaces = '';
  for (let i = 0; i < rawValue.length; i++) {
    const ch = rawValue[i]!;
    if (!inQuote && (ch === '#' || ch === ';')) break;
    if (ch === '"') {
      if (trailingSpaces) { out += trailingSpaces; trailingSpaces = ''; }
      inQuote = !inQuote;
      continue;
    }
    if (ch === '\\') {
      if (trailingSpaces) { out += trailingSpaces; trailingSpaces = ''; }
      if (i + 1 >= rawValue.length) return { error: 'dangling escape in git config value', line: startLine };
      const next = rawValue[++i]!;
      if (next === 'n') out += '\n';
      else if (next === 't') out += '\t';
      else if (next === 'b') out += '\b';
      else if (next === '"' || next === '\\') out += next;
      else return { error: 'invalid escape sequence in git config value', line: startLine };
      continue;
    }
    if (!inQuote && (ch === ' ' || ch === '\t')) {
      if (out.length > 0) trailingSpaces += ch;
      continue;
    }
    if (trailingSpaces) { out += trailingSpaces; trailingSpaces = ''; }
    out += ch;
  }
  if (inQuote) return { error: 'unclosed double quote in git config value', line: startLine };
  return { value: out };
}

function parseGitKeyValue(trimmed: string, section: string, subsection: string | null, startLine: number): GitConfigEntry | { error: string; line: number } {
  const eq = trimmed.indexOf('=');
  const keyRaw = (eq === -1 ? trimmed.split(/[;#]/, 1)[0]! : trimmed.slice(0, eq)).trim();
  if (!isValidGitKey(keyRaw)) {
    return { error: 'invalid git config key syntax', line: startLine };
  }
  if (eq === -1) {
    return { section, subsection, key: keyRaw.toLowerCase(), value: 'true', line: startLine };
  }
  const val = parseGitValue(trimmed.slice(eq + 1), startLine);
  if ('error' in val) return val;
  return { section, subsection, key: keyRaw.toLowerCase(), value: val.value, line: startLine };
}

export function parseGitConfig(input: string): GitConfigResult {
  const src = (input.startsWith('\uFEFF') ? input.slice(1) : input).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rawLines = src.split('\n');
  const entries: GitConfigEntry[] = [];
  let section: string | null = null;
  let subsection: string | null = null;

  for (let idx = 0; idx < rawLines.length; idx++) {
    const startLine = idx + 1;
    const first = rawLines[idx]!;
    const firstTrimmed = first.trimStart();
    if (!firstTrimmed || firstTrimmed.startsWith('#') || firstTrimmed.startsWith(';')) continue;

    const parts: string[] = [];
    let inQuote = false;
    for (;;) {
      const seg = rawLines[idx]!;
      const st = scanContinuationSegment(seg, inQuote);
      inQuote = st.inQuote;
      if (st.continued && idx + 1 < rawLines.length) {
        parts.push(seg.slice(0, -1));
        idx++;
        continue;
      }
      parts.push(seg);
      break;
    }
    let trimmed = (parts.length === 1 ? parts[0]! : parts.join('')).trimStart();
    if (trimmed.startsWith('[')) {
      const hdr = parseGitSectionHeader(trimmed, startLine);
      if ('error' in hdr) return { ok: false, error: hdr.error, line: hdr.line };
      section = hdr.section;
      subsection = hdr.subsection;
      trimmed = hdr.rest.trimStart();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    }
    if (section === null) {
      return { ok: false, error: 'key-value entry before any [section] header', line: startLine };
    }
    const kv = parseGitKeyValue(trimmed, section, subsection, startLine);
    if ('error' in kv) return { ok: false, error: kv.error, line: kv.line };
    entries.push(kv);
  }
  return { ok: true, entries };
}

/**
 * Single-pass physical-line scanner carrying quote state across Git config
 * line continuations so every input character is visited at most once (O(N)).
 */
function scanContinuationSegment(seg: string, inQuoteStart: boolean): { continued: boolean; inQuote: boolean } {
  let inQuote = inQuoteStart;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!;
    if (ch === '\\') {
      if (i + 1 === seg.length) return { continued: true, inQuote };
      i++;
      continue;
    }
    if (ch === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (!inQuote && (ch === '#' || ch === ';')) {
      return { continued: false, inQuote };
    }
  }
  return { continued: false, inQuote };
}

function isValidGitKey(key: string): boolean {
  if (!key) return false;
  const first = key.charCodeAt(0);
  if (!((first >= 65 && first <= 90) || (first >= 97 && first <= 122))) return false;
  for (let i = 1; i < key.length; i++) {
    const c = key.charCodeAt(i);
    const ok = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45;
    if (!ok) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// TOML Parser (for .codex/config.toml)
// ---------------------------------------------------------------------------

export type TomlValue =
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: number }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'array'; items: TomlValue[] }
  | { kind: 'table'; entries: Array<{ key: string[]; value: TomlValue }> };

export interface TomlTableHeader {
  path: string[];
  array: boolean;
  line: number;
}

export interface TomlEntry {
  path: string[];
  value: TomlValue;
  line: number;
}

export type TomlResult =
  | { ok: true; tables: TomlTableHeader[]; entries: TomlEntry[] }
  | { ok: false; error: string; line: number };

class TomlParseError extends Error {
  readonly line: number;
  constructor(message: string, line: number) {
    super(message);
    this.line = line;
  }
}

const MAX_TOML_KEY_DEPTH = 32;
const MAX_TOML_ENTRIES = 20_000;

class TomlParser {
  private readonly src: string;
  private pos = 0;
  private line = 1;

  constructor(input: string) {
    this.src = (input.startsWith('\uFEFF') ? input.slice(1) : input).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  }

  parse(): TomlResult {
    const tables: TomlTableHeader[] = [];
    const entries: TomlEntry[] = [];
    const rootScope: TomlScope = new Map();
    let currentTable: string[] = [];
    let currentScope: TomlScope = rootScope;
    try {
      while (this.pos < this.src.length) {
        this.skipSpacesAndComments(true);
        if (this.pos >= this.src.length) break;
        if (this.src[this.pos] === '[') {
          const hdr = this.parseTableHeader();
          if (tables.length >= MAX_TOML_ENTRIES) this.fail('maximum TOML table count exceeded');
          currentScope = enterTomlTableScope(rootScope, hdr.path, hdr.array, (msg) => this.fail(msg, hdr.line));
          tables.push(hdr);
          currentTable = hdr.path;
          this.expectLineEnd();
          continue;
        }
        const entryLine = this.line;
        const keyPath = this.parseDottedKey();
        const fullPath = [...currentTable, ...keyPath];
        if (fullPath.length > MAX_TOML_KEY_DEPTH) this.fail('maximum TOML key depth exceeded', entryLine);
        this.skipHorizontal();
        if (this.src[this.pos] !== '=') this.fail('expected "=" after TOML key');
        this.pos++;
        this.skipHorizontal();
        const value = this.parseValue(0);
        const failAt = (msg: string): never => this.fail(msg, entryLine);
        registerTomlEntry(currentScope, keyPath, value, failAt);
        pushFlattenedEntries(entries, fullPath, value, entryLine, failAt);
        this.expectLineEnd();
      }
      return { ok: true, tables, entries };
    } catch (err) {
      if (err instanceof TomlParseError) return { ok: false, error: err.message, line: err.line };
      return { ok: false, error: err instanceof Error ? err.message : String(err), line: this.line };
    }
  }

  private fail(message: string, line = this.line): never {
    throw new TomlParseError(message, line);
  }

  private skipHorizontal(): void {
    while (this.pos < this.src.length && (this.src[this.pos] === ' ' || this.src[this.pos] === '\t')) this.pos++;
  }

  private skipSpacesAndComments(newlines: boolean): void {
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos]!;
      if (ch === ' ' || ch === '\t') {
        this.pos++;
      } else if (newlines && ch === '\n') {
        this.pos++;
        this.line++;
      } else if (ch === '#') {
        while (this.pos < this.src.length && this.src[this.pos] !== '\n') this.pos++;
      } else {
        break;
      }
    }
  }

  private expectLineEnd(): void {
    this.skipHorizontal();
    if (this.src[this.pos] === '#') {
      while (this.pos < this.src.length && this.src[this.pos] !== '\n') this.pos++;
    }
    if (this.pos >= this.src.length) return;
    if (this.src[this.pos] === '\n') {
      this.pos++;
      this.line++;
      return;
    }
    this.fail('unexpected trailing token after TOML entry');
  }

  private parseTableHeader(): TomlTableHeader {
    const startLine = this.line;
    const isArray = this.src[this.pos + 1] === '[';
    this.pos += isArray ? 2 : 1;
    this.skipHorizontal();
    const path = this.parseDottedKey();
    this.skipHorizontal();
    if (isArray) {
      if (this.src.slice(this.pos, this.pos + 2) !== ']]') this.fail('unclosed [[table]] header', startLine);
      this.pos += 2;
    } else {
      if (this.src[this.pos] !== ']') this.fail('unclosed [table] header', startLine);
      this.pos++;
    }
    return { path, array: isArray, line: startLine };
  }

  private parseDottedKey(): string[] {
    const parts: string[] = [];
    while (true) {
      if (parts.length >= MAX_TOML_KEY_DEPTH) this.fail('maximum TOML key depth exceeded');
      this.skipHorizontal();
      const ch = this.src[this.pos];
      if (ch === '"') parts.push(this.parseBasicString(false));
      else if (ch === "'") parts.push(this.parseLiteralString(false));
      else parts.push(this.parseBareKey());
      this.skipHorizontal();
      if (this.src[this.pos] === '.') {
        this.pos++;
        continue;
      }
      break;
    }
    return parts;
  }

  private parseBareKey(): string {
    const start = this.pos;
    while (this.pos < this.src.length) {
      const c = this.src.charCodeAt(this.pos);
      const ok = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 45;
      if (!ok) break;
      this.pos++;
    }
    if (this.pos === start) this.fail('expected TOML key');
    return this.src.slice(start, this.pos);
  }

  private parseValue(depth: number): TomlValue {
    if (depth > 32) this.fail('maximum TOML nesting depth exceeded');
    const ch = this.src[this.pos];
    if (ch === undefined) this.fail('unexpected end of TOML value');
    if (ch === '"') {
      const multiline = this.src.slice(this.pos, this.pos + 3) === '"""';
      return { kind: 'string', value: this.parseBasicString(multiline) };
    }
    if (ch === "'") {
      const multiline = this.src.slice(this.pos, this.pos + 3) === "'''";
      return { kind: 'string', value: this.parseLiteralString(multiline) };
    }
    if (ch === '[') return this.parseArray(depth + 1);
    if (ch === '{') return this.parseInlineTable(depth + 1);
    return this.parseScalar();
  }

  private parseBasicString(multiline: boolean): string {
    const startLine = this.line;
    const delim = multiline ? '"""' : '"';
    this.pos += delim.length;
    if (multiline && this.src[this.pos] === '\n') { this.pos++; this.line++; }
    let out = '';
    while (this.pos < this.src.length) {
      if (multiline && this.src.slice(this.pos, this.pos + 3) === '"""') {
        this.pos += 3;
        return out;
      }
      const ch = this.src[this.pos]!;
      if (!multiline && ch === '"') { this.pos++; return out; }
      if (!multiline && ch === '\n') this.fail('unclosed basic string', startLine);
      if (ch === '\\') {
        this.pos++;
        out += this.parseTomlEscape(multiline, startLine);
        continue;
      }
      if (ch === '\n') this.line++;
      out += ch;
      this.pos++;
    }
    this.fail('unclosed basic string', startLine);
  }

  private parseTomlEscape(multiline: boolean, startLine: number): string {
    if (this.pos >= this.src.length) this.fail('unterminated TOML escape', startLine);
    const esc = this.src[this.pos++]!;
    if (multiline && (esc === '\n' || esc === ' ' || esc === '\t')) {
      if (esc === '\n') this.line++;
      while (this.pos < this.src.length && (this.src[this.pos] === ' ' || this.src[this.pos] === '\t' || this.src[this.pos] === '\n')) {
        if (this.src[this.pos] === '\n') this.line++;
        this.pos++;
      }
      return '';
    }
    switch (esc) {
      case 'b': return '\b';
      case 't': return '\t';
      case 'n': return '\n';
      case 'f': return '\f';
      case 'r': return '\r';
      case '"': return '"';
      case '\\': return '\\';
      case 'u':
      case 'U': {
        const width = esc === 'u' ? 4 : 8;
        const hex = this.src.slice(this.pos, this.pos + width);
        if (hex.length !== width || !isHexString(hex)) this.fail(`invalid \\${esc} escape in TOML string`);
        this.pos += width;
        const cp = parseInt(hex, 16);
        if (cp > 0x10ffff) this.fail('TOML unicode escape out of range');
        return String.fromCodePoint(cp);
      }
      default:
        this.fail('invalid TOML escape sequence');
    }
  }

  private parseLiteralString(multiline: boolean): string {
    const startLine = this.line;
    const delim = multiline ? "'''" : "'";
    this.pos += delim.length;
    if (multiline && this.src[this.pos] === '\n') { this.pos++; this.line++; }
    let out = '';
    while (this.pos < this.src.length) {
      if (multiline && this.src.slice(this.pos, this.pos + 3) === "'''") {
        this.pos += 3;
        return out;
      }
      const ch = this.src[this.pos]!;
      if (!multiline && ch === "'") { this.pos++; return out; }
      if (!multiline && ch === '\n') this.fail('unclosed literal string', startLine);
      if (ch === '\n') this.line++;
      out += ch;
      this.pos++;
    }
    this.fail('unclosed literal string', startLine);
  }

  private parseArray(depth: number): TomlValue {
    const startLine = this.line;
    this.pos++;
    const items: TomlValue[] = [];
    this.skipSpacesAndComments(true);
    if (this.src[this.pos] === ']') {
      this.pos++;
      return { kind: 'array', items };
    }
    while (this.pos < this.src.length) {
      this.skipSpacesAndComments(true);
      items.push(this.parseValue(depth));
      this.skipSpacesAndComments(true);
      const ch = this.src[this.pos];
      if (ch === ',') {
        this.pos++;
        this.skipSpacesAndComments(true);
        if (this.src[this.pos] === ']') {
          this.pos++;
          return { kind: 'array', items };
        }
        continue;
      }
      if (ch === ']') {
        this.pos++;
        return { kind: 'array', items };
      }
      this.fail('expected "," or "]" in TOML array');
    }
    this.fail('unclosed TOML array', startLine);
  }

  private parseInlineTable(depth: number): TomlValue {
    const startLine = this.line;
    this.pos++;
    const entries: Array<{ key: string[]; value: TomlValue }> = [];
    this.skipHorizontal();
    if (this.src[this.pos] === '}') {
      this.pos++;
      return { kind: 'table', entries };
    }
    while (this.pos < this.src.length) {
      this.skipHorizontal();
      const key = this.parseDottedKey();
      this.skipHorizontal();
      if (this.src[this.pos] !== '=') this.fail('expected "=" in TOML inline table');
      this.pos++;
      this.skipHorizontal();
      const value = this.parseValue(depth);
      entries.push({ key, value });
      this.skipHorizontal();
      const ch = this.src[this.pos];
      if (ch === ',') {
        this.pos++;
        continue;
      }
      if (ch === '}') {
        this.pos++;
        return { kind: 'table', entries };
      }
      this.fail('expected "," or "}" in TOML inline table');
    }
    this.fail('unclosed TOML inline table', startLine);
  }

  private parseScalar(): TomlValue {
    const start = this.pos;
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos]!;
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '#' || ch === ',' || ch === ']' || ch === '}') break;
      this.pos++;
    }
    const raw = this.src.slice(start, this.pos);
    if (!raw) this.fail('expected TOML scalar value');
    if (raw === 'true') return { kind: 'boolean', value: true };
    if (raw === 'false') return { kind: 'boolean', value: false };
    const cleaned = raw.replace(/_/g, '');
    if (/^[+-]?(?:0x[0-9a-fA-F]+|0o[0-7]+|0b[01]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(cleaned)) {
      return { kind: 'number', value: Number(cleaned) };
    }
    if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return { kind: 'string', value: raw };
    this.fail('invalid TOML value syntax');
  }
}

type TomlScope = Map<string, TomlNode>;

type TomlTableOrigin = 'super' | 'dotted' | 'explicit';

type TomlNode =
  | { kind: 'scalar' }
  | { kind: 'inline-table'; children: TomlScope }
  | { kind: 'table'; origin: TomlTableOrigin; children: TomlScope }
  | { kind: 'array-table'; elements: TomlScope[] };

function enterTomlTableScope(
  root: TomlScope,
  segments: string[],
  isArray: boolean,
  fail: (msg: string) => never,
): TomlScope {
  let scope = root;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    const existing = scope.get(seg);
    if (!existing) {
      const next: TomlScope = new Map();
      scope.set(seg, { kind: 'table', origin: 'super', children: next });
      scope = next;
    } else if (existing.kind === 'table') {
      scope = existing.children;
    } else if (existing.kind === 'array-table') {
      scope = existing.elements[existing.elements.length - 1]!;
    } else {
      fail('conflicting TOML key definition');
    }
  }
  const last = segments[segments.length - 1]!;
  const existing = scope.get(last);
  if (isArray) {
    if (!existing) {
      const elem: TomlScope = new Map();
      scope.set(last, { kind: 'array-table', elements: [elem] });
      return elem;
    }
    if (existing.kind === 'array-table') {
      const elem: TomlScope = new Map();
      existing.elements.push(elem);
      return elem;
    }
    fail('conflicting TOML array-of-tables key');
  }
  if (!existing) {
    const next: TomlScope = new Map();
    scope.set(last, { kind: 'table', origin: 'explicit', children: next });
    return next;
  }
  if (existing.kind === 'table') {
    if (existing.origin === 'explicit') fail('duplicate TOML table header');
    if (existing.origin === 'dotted') fail('conflicting TOML table redefinition');
    existing.origin = 'explicit';
    return existing.children;
  }
  fail('conflicting TOML key definition');
}

function buildTomlValueNode(value: TomlValue, fail: (msg: string) => never): TomlNode {
  if (value.kind === 'table') {
    const children: TomlScope = new Map();
    for (const child of value.entries) {
      registerTomlEntry(children, child.key, child.value, fail);
    }
    return { kind: 'inline-table', children };
  }
  if (value.kind === 'array') {
    for (const item of value.items) {
      if (item.kind === 'table' || item.kind === 'array') {
        buildTomlValueNode(item, fail);
      }
    }
  }
  return { kind: 'scalar' };
}

function registerTomlEntry(
  startScope: TomlScope,
  keyPath: string[],
  value: TomlValue,
  fail: (msg: string) => never,
): void {
  let scope = startScope;
  for (let i = 0; i < keyPath.length - 1; i++) {
    const seg = keyPath[i]!;
    const existing = scope.get(seg);
    if (!existing) {
      const next: TomlScope = new Map();
      scope.set(seg, { kind: 'table', origin: 'dotted', children: next });
      scope = next;
    } else if (existing.kind === 'table' && existing.origin === 'dotted') {
      scope = existing.children;
    } else {
      fail('duplicate or conflicting TOML key');
    }
  }
  const last = keyPath[keyPath.length - 1]!;
  if (scope.has(last)) {
    fail('duplicate TOML key');
  }
  scope.set(last, buildTomlValueNode(value, fail));
}

function pushFlattenedEntries(
  out: TomlEntry[],
  prefix: string[],
  value: TomlValue,
  line: number,
  fail: (msg: string) => never,
): void {
  if (prefix.length > MAX_TOML_KEY_DEPTH) fail('maximum TOML key depth exceeded');
  if (out.length >= MAX_TOML_ENTRIES) fail('maximum TOML entry count exceeded');
  out.push({ path: prefix, value, line });
  if (value.kind === 'table') {
    for (const child of value.entries) {
      pushFlattenedEntries(out, [...prefix, ...child.key], child.value, line, fail);
    }
  }
}

export function parseToml(text: string): TomlResult {
  return new TomlParser(text).parse();
}
