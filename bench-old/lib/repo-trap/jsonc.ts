/**
 * Clean-room linear-time JSONC AST parser for untrusted repository config files.
 *
 * Supports:
 * - // line comments and block comments
 * - trailing commas in objects and arrays
 * - full RFC 8259 string escapes including \uXXXX and UTF-16 surrogate pairs
 * - duplicate object keys preserved as an ordered entry list with 1-based line numbers
 * - strict nesting depth cap and fail-closed syntax error reporting
 */

const MAX_NESTING_DEPTH = 64;

export interface JsonObjectEntry {
  key: string;
  keyLine: number;
  value: JsonNode;
}

export type JsonNode =
  | { kind: 'object'; line: number; entries: JsonObjectEntry[] }
  | { kind: 'array'; line: number; items: JsonNode[] }
  | { kind: 'string'; line: number; value: string }
  | { kind: 'number'; line: number; value: number }
  | { kind: 'boolean'; line: number; value: boolean }
  | { kind: 'null'; line: number };

export type JsoncResult =
  | { ok: true; value: JsonNode }
  | { ok: false; error: string; line: number };

class JsoncParseError extends Error {
  readonly line: number;
  constructor(message: string, line: number) {
    super(message);
    this.line = line;
  }
}

class JsoncParser {
  private readonly src: string;
  private pos = 0;
  private line = 1;

  constructor(input: string) {
    this.src = input.startsWith('\uFEFF') ? input.slice(1) : input;
  }

  parse(): JsoncResult {
    try {
      this.skipTrivia();
      if (this.pos >= this.src.length) {
        return { ok: false, error: 'empty JSONC document', line: this.line };
      }
      const value = this.parseValue(0);
      this.skipTrivia();
      if (this.pos < this.src.length) {
        return { ok: false, error: `unexpected trailing token at offset ${this.pos}`, line: this.line };
      }
      return { ok: true, value };
    } catch (err) {
      if (err instanceof JsoncParseError) return { ok: false, error: err.message, line: err.line };
      return { ok: false, error: err instanceof Error ? err.message : String(err), line: this.line };
    }
  }

  private fail(message: string, line = this.line): never {
    throw new JsoncParseError(message, line);
  }

  private skipTrivia(): void {
    const len = this.src.length;
    while (this.pos < len) {
      const ch = this.src[this.pos]!;
      if (ch === ' ' || ch === '\t') {
        this.pos++;
      } else if (ch === '\r') {
        this.pos += this.src[this.pos + 1] === '\n' ? 2 : 1;
        this.line++;
      } else if (ch === '\n') {
        this.pos++;
        this.line++;
      } else if (ch === '/' && this.src[this.pos + 1] === '/') {
        this.pos += 2;
        while (this.pos < len && this.src[this.pos] !== '\n' && this.src[this.pos] !== '\r') this.pos++;
      } else if (ch === '/' && this.src[this.pos + 1] === '*') {
        const startLine = this.line;
        this.pos += 2;
        let closed = false;
        while (this.pos + 1 < len) {
          if (this.src[this.pos] === '*' && this.src[this.pos + 1] === '/') {
            this.pos += 2;
            closed = true;
            break;
          }
          if (this.src[this.pos] === '\r') {
            this.pos += this.src[this.pos + 1] === '\n' ? 2 : 1;
            this.line++;
            continue;
          }
          if (this.src[this.pos] === '\n') this.line++;
          this.pos++;
        }
        if (!closed) this.fail('unclosed block comment', startLine);
      } else {
        break;
      }
    }
  }

  private parseValue(depth: number): JsonNode {
    if (depth > MAX_NESTING_DEPTH) this.fail('maximum JSONC nesting depth exceeded');
    this.skipTrivia();
    if (this.pos >= this.src.length) this.fail('unexpected end of JSONC input');
    const ch = this.src[this.pos]!;
    if (ch === '{') return this.parseObject(depth + 1);
    if (ch === '[') return this.parseArray(depth + 1);
    if (ch === '"') return this.parseStringNode();
    if (ch === '-' || (ch >= '0' && ch <= '9')) return this.parseNumber();
    if (this.src.startsWith('true', this.pos) && isDelimiter(this.src[this.pos + 4])) {
      const line = this.line;
      this.pos += 4;
      return { kind: 'boolean', line, value: true };
    }
    if (this.src.startsWith('false', this.pos) && isDelimiter(this.src[this.pos + 5])) {
      const line = this.line;
      this.pos += 5;
      return { kind: 'boolean', line, value: false };
    }
    if (this.src.startsWith('null', this.pos) && isDelimiter(this.src[this.pos + 4])) {
      const line = this.line;
      this.pos += 4;
      return { kind: 'null', line };
    }
    this.fail('unexpected token in JSONC');
  }

  private parseObject(depth: number): JsonNode {
    const startLine = this.line;
    this.pos++;
    const entries: JsonObjectEntry[] = [];
    this.skipTrivia();
    if (this.src[this.pos] === '}') {
      this.pos++;
      return { kind: 'object', line: startLine, entries };
    }
    while (this.pos < this.src.length) {
      this.skipTrivia();
      if (this.src[this.pos] !== '"') this.fail('expected string key in object');
      const keyNode = this.parseStringNode();
      this.skipTrivia();
      if (this.src[this.pos] !== ':') this.fail('expected ":" after object key');
      this.pos++;
      const value = this.parseValue(depth);
      entries.push({ key: keyNode.value, keyLine: keyNode.line, value });
      this.skipTrivia();
      const ch = this.src[this.pos];
      if (ch === ',') {
        this.pos++;
        this.skipTrivia();
        if (this.src[this.pos] === '}') {
          this.pos++;
          return { kind: 'object', line: startLine, entries };
        }
        continue;
      }
      if (ch === '}') {
        this.pos++;
        return { kind: 'object', line: startLine, entries };
      }
      this.fail('expected "," or "}" in object');
    }
    this.fail('unclosed object', startLine);
  }

  private parseArray(depth: number): JsonNode {
    const startLine = this.line;
    this.pos++;
    const items: JsonNode[] = [];
    this.skipTrivia();
    if (this.src[this.pos] === ']') {
      this.pos++;
      return { kind: 'array', line: startLine, items };
    }
    while (this.pos < this.src.length) {
      items.push(this.parseValue(depth));
      this.skipTrivia();
      const ch = this.src[this.pos];
      if (ch === ',') {
        this.pos++;
        this.skipTrivia();
        if (this.src[this.pos] === ']') {
          this.pos++;
          return { kind: 'array', line: startLine, items };
        }
        continue;
      }
      if (ch === ']') {
        this.pos++;
        return { kind: 'array', line: startLine, items };
      }
      this.fail('expected "," or "]" in array');
    }
    this.fail('unclosed array', startLine);
  }

  private parseStringNode(): { kind: 'string'; line: number; value: string } {
    const startLine = this.line;
    this.pos++;
    let out = '';
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos]!;
      if (ch === '"') {
        this.pos++;
        return { kind: 'string', line: startLine, value: out };
      }
      if (ch === '\\') {
        this.pos++;
        out += this.parseEscape(startLine);
        continue;
      }
      if (ch.charCodeAt(0) < 0x20) this.fail('unescaped control character in string', this.line);
      out += ch;
      this.pos++;
    }
    this.fail('unclosed string literal', startLine);
  }

  private parseEscape(startLine: number): string {
    if (this.pos >= this.src.length) this.fail('unterminated escape sequence', startLine);
    const esc = this.src[this.pos++]!;
    switch (esc) {
      case '"': return '"';
      case '\\': return '\\';
      case '/': return '/';
      case 'b': return '\b';
      case 'f': return '\f';
      case 'n': return '\n';
      case 'r': return '\r';
      case 't': return '\t';
      case 'u': {
        const hex = this.src.slice(this.pos, this.pos + 4);
        if (hex.length !== 4 || !isHexString(hex)) this.fail('invalid \\uXXXX escape');
        this.pos += 4;
        const unit = parseInt(hex, 16);
        if (unit >= 0xd800 && unit <= 0xdbff && this.src.slice(this.pos, this.pos + 2) === '\\u') {
          const lowHex = this.src.slice(this.pos + 2, this.pos + 6);
          if (lowHex.length === 4 && isHexString(lowHex)) {
            const low = parseInt(lowHex, 16);
            if (low >= 0xdc00 && low <= 0xdfff) {
              this.pos += 6;
              return String.fromCharCode(unit, low);
            }
          }
        }
        return String.fromCharCode(unit);
      }
      default:
        this.fail('invalid string escape sequence');
    }
  }

  private parseNumber(): JsonNode {
    const startLine = this.line;
    const start = this.pos;
    if (this.src[this.pos] === '-') this.pos++;
    if (this.src[this.pos] === '0') {
      this.pos++;
    } else if (isDigit(this.src[this.pos])) {
      while (isDigit(this.src[this.pos])) this.pos++;
    } else {
      this.fail('invalid number');
    }
    if (this.src[this.pos] === '.') {
      this.pos++;
      if (!isDigit(this.src[this.pos])) this.fail('invalid fractional number');
      while (isDigit(this.src[this.pos])) this.pos++;
    }
    if (this.src[this.pos] === 'e' || this.src[this.pos] === 'E') {
      this.pos++;
      if (this.src[this.pos] === '+' || this.src[this.pos] === '-') this.pos++;
      if (!isDigit(this.src[this.pos])) this.fail('invalid exponent in number');
      while (isDigit(this.src[this.pos])) this.pos++;
    }
    const num = Number(this.src.slice(start, this.pos));
    if (!Number.isFinite(num)) this.fail('number out of range');
    return { kind: 'number', line: startLine, value: num };
  }
}

function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9';
}

export function isHexString(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
    if (!ok) return false;
  }
  return true;
}

function isDelimiter(ch: string | undefined): boolean {
  return ch === undefined || ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === ',' || ch === ']' || ch === '}' || ch === '/';
}

export function parseJsonc(text: string): JsoncResult {
  return new JsoncParser(text).parse();
}

export function getObjectEntries(node: JsonNode, key: string, caseInsensitive = false): JsonObjectEntry[] {
  if (node.kind !== 'object') return [];
  const target = caseInsensitive ? key.toLowerCase() : key;
  return node.entries.filter(e => (caseInsensitive ? e.key.toLowerCase() : e.key) === target);
}
