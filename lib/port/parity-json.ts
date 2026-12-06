import { PortError } from './types';

export type JsonTokenKind =
  | 'begin_object'
  | 'end_object'
  | 'begin_array'
  | 'end_array'
  | 'key'
  | 'string'
  | 'number'
  | 'literal';

export interface JsonToken {
  path: string;
  kind: JsonTokenKind;
  lexeme: string;
}

export interface ParityTolerance {
  name: string;
  cases: string[];
  path: string;
  abs?: number;
  rel?: number;
  reason: string;
  expires?: string;
}

export interface JsonCompareResult {
  equal: boolean;
  applied: string[];
  first_diff?: { path: string; reference: string; port: string; reason: string };
}

const MAX_JSON_DEPTH = 512;
const NUMBER_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const WS = new Set([' ', '\t', '\n', '\r']);

function escapePointerSegment(seg: string): string {
  return seg.replace(/~/g, '~0').replace(/\//g, '~1');
}

class JsonLexer {
  private pos = 0;
  readonly tokens: JsonToken[] = [];

  constructor(private readonly text: string) {}

  run(): JsonToken[] {
    this.skipWs();
    this.value('', 0);
    this.skipWs();
    if (this.pos !== this.text.length) this.fail('trailing characters after the JSON value');
    return this.tokens;
  }

  private fail(msg: string): never {
    throw new SyntaxError(msg + ' at offset ' + this.pos);
  }

  private skipWs(): void {
    while (this.pos < this.text.length && WS.has(this.text[this.pos]!)) this.pos += 1;
  }

  private stringLexeme(): string {
    const start = this.pos;
    this.pos += 1;
    while (this.pos < this.text.length) {
      const ch = this.text[this.pos]!;
      if (ch === '\\') {
        this.pos += 2;
        continue;
      }
      if (ch === '"') {
        this.pos += 1;
        const lexeme = this.text.slice(start, this.pos);
        try {
          JSON.parse(lexeme);
        } catch {
          this.fail('invalid string literal');
        }
        return lexeme;
      }
      if (ch < ' ') this.fail('control character inside a string');
      this.pos += 1;
    }
    return this.fail('unterminated string');
  }

  private value(path: string, depth: number): void {
    if (depth > MAX_JSON_DEPTH) this.fail('JSON nesting exceeds ' + MAX_JSON_DEPTH);
    const ch = this.text[this.pos];
    if (ch === '{') return this.object(path, depth);
    if (ch === '[') return this.array(path, depth);
    if (ch === '"') {
      this.tokens.push({ path, kind: 'string', lexeme: this.stringLexeme() });
      return;
    }
    for (const lit of ['true', 'false', 'null']) {
      if (this.text.startsWith(lit, this.pos)) {
        this.pos += lit.length;
        this.tokens.push({ path, kind: 'literal', lexeme: lit });
        return;
      }
    }
    NUMBER_RE.lastIndex = this.pos;
    const m = NUMBER_RE.exec(this.text);
    if (!m || m[0].length === 0) this.fail('unexpected token');
    this.pos += m![0].length;
    this.tokens.push({ path, kind: 'number', lexeme: m![0] });
  }

  private object(path: string, depth: number): void {
    this.tokens.push({ path, kind: 'begin_object', lexeme: '{' });
    this.pos += 1;
    this.skipWs();
    if (this.text[this.pos] === '}') {
      this.pos += 1;
      this.tokens.push({ path, kind: 'end_object', lexeme: '}' });
      return;
    }
    for (;;) {
      this.skipWs();
      if (this.text[this.pos] !== '"') this.fail('expected an object key');
      const keyLexeme = this.stringLexeme();
      this.tokens.push({ path, kind: 'key', lexeme: keyLexeme });
      this.skipWs();
      if (this.text[this.pos] !== ':') this.fail('expected ":" after an object key');
      this.pos += 1;
      this.skipWs();
      this.value(path + '/' + escapePointerSegment(JSON.parse(keyLexeme) as string), depth + 1);
      this.skipWs();
      const sep = this.text[this.pos];
      this.pos += 1;
      if (sep === '}') break;
      if (sep !== ',') this.fail('expected "," or "}" in an object');
    }
    this.tokens.push({ path, kind: 'end_object', lexeme: '}' });
  }

  private array(path: string, depth: number): void {
    this.tokens.push({ path, kind: 'begin_array', lexeme: '[' });
    this.pos += 1;
    this.skipWs();
    if (this.text[this.pos] === ']') {
      this.pos += 1;
      this.tokens.push({ path, kind: 'end_array', lexeme: ']' });
      return;
    }
    for (let index = 0; ; index += 1) {
      this.skipWs();
      this.value(path + '/' + index, depth + 1);
      this.skipWs();
      const sep = this.text[this.pos];
      this.pos += 1;
      if (sep === ']') break;
      if (sep !== ',') this.fail('expected "," or "]" in an array');
    }
    this.tokens.push({ path, kind: 'end_array', lexeme: ']' });
  }
}

/** Tokenizes JSON without ever converting a number lexeme, so 64-bit integers survive exactly. */
export function tokenizeJson(text: string): JsonToken[] {
  return new JsonLexer(text).run();
}

function invalid(pointer: string, message: string, source: string): never {
  throw new PortError('PORT_CONFIG_INVALID', pointer + ': ' + message + ' [source: ' + source + ']');
}

function patternsOverlap(a: string, b: string): boolean {
  const as = a.split('/');
  const bs = b.split('/');
  if (as.length !== bs.length) return false;
  return as.every((seg, i) => seg === bs[i] || seg === '*' || bs[i] === '*');
}

function validateOneTolerance(raw: unknown, pointer: string, source: string): ParityTolerance {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid(pointer, 'must be an object', source);
  const obj = raw as Record<string, unknown>;
  const allowed = new Set(['name', 'case', 'cases', 'path', 'abs', 'rel', 'reason', 'expires']);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) invalid(pointer + '/' + key, 'unknown key', source);
  }
  if (typeof obj.name !== 'string' || !obj.name.trim()) invalid(pointer + '/name', 'must name the accepted loss', source);
  const rawCases = obj.cases !== undefined ? obj.cases : obj.case !== undefined ? [obj.case] : undefined;
  if (!Array.isArray(rawCases) || rawCases.length === 0 || rawCases.some((c) => typeof c !== 'string' || !c)) {
    invalid(pointer + '/cases', 'must list at least one exact case id', source);
  }
  const cases = rawCases as string[];
  for (const c of cases) {
    if (/[*?\[\]{}]/.test(c)) {
      throw new PortError('PORT_TOLERANCE_WILDCARD', pointer + '/cases: "' + c + '" is a wildcard; a tolerance names exact case ids [source: ' + source + ']');
    }
  }
  if (typeof obj.path !== 'string' || !obj.path.startsWith('/')) invalid(pointer + '/path', 'must be a JSON pointer starting with "/"', source);
  const pathStr = obj.path as string;
  for (const seg of pathStr.split('/').slice(1)) {
    if (seg !== '*' && seg.includes('*')) {
      throw new PortError('PORT_TOLERANCE_WILDCARD', pointer + '/path: "*" may only stand for one whole array index segment [source: ' + source + ']');
    }
  }
  const out: ParityTolerance = { name: obj.name as string, cases: [...cases], path: pathStr, reason: '' };
  for (const key of ['abs', 'rel'] as const) {
    if (obj[key] === undefined) continue;
    if (typeof obj[key] !== 'number' || !Number.isFinite(obj[key]) || (obj[key] as number) < 0) {
      invalid(pointer + '/' + key, 'must be a finite number >= 0', source);
    }
    out[key] = obj[key] as number;
  }
  if (out.abs === undefined && out.rel === undefined) invalid(pointer, 'needs "abs" or "rel"', source);
  if (typeof obj.reason !== 'string' || obj.reason.trim().length < 10) invalid(pointer + '/reason', 'must explain the loss in at least 10 characters', source);
  out.reason = obj.reason as string;
  if (obj.expires !== undefined) {
    if (typeof obj.expires !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(obj.expires)) invalid(pointer + '/expires', 'must be YYYY-MM-DD', source);
    out.expires = obj.expires as string;
  }
  return out;
}

export function validateTolerances(raw: readonly unknown[] | undefined, source: string): ParityTolerance[] {
  const out = (raw ?? []).map((item, i) => validateOneTolerance(item, '/parity/tolerances/' + i, source));
  const names = new Set<string>();
  for (let i = 0; i < out.length; i += 1) {
    if (names.has(out[i]!.name)) invalid('/parity/tolerances/' + i + '/name', 'duplicate tolerance name "' + out[i]!.name + '"', source);
    names.add(out[i]!.name);
    for (let j = 0; j < i; j += 1) {
      const shared = out[i]!.cases.filter((c) => out[j]!.cases.includes(c));
      if (shared.length > 0 && patternsOverlap(out[i]!.path, out[j]!.path)) {
        invalid('/parity/tolerances/' + i, 'overlaps "' + out[j]!.name + '" on case "' + shared[0] + '"', source);
      }
    }
  }
  return out;
}

function matchTolerance(pointer: string, tolerances: readonly ParityTolerance[]): ParityTolerance | null {
  const segs = pointer.split('/');
  for (const tol of tolerances) {
    const pat = tol.path.split('/');
    if (pat.length !== segs.length) continue;
    if (pat.every((p, i) => p === segs[i] || (p === '*' && /^\d+$/.test(segs[i]!)))) return tol;
  }
  return null;
}

function numbersWithin(refLexeme: string, portLexeme: string, tol: ParityTolerance): boolean {
  const isInt = (s: string) => /^-?\d+$/.test(s);
  let diff: number;
  let scale: number;
  if (isInt(refLexeme) && isInt(portLexeme)) {
    const a = BigInt(refLexeme);
    const b = BigInt(portLexeme);
    const d = a > b ? a - b : b - a;
    diff = Number(d);
    const abs = (v: bigint) => (v < 0n ? -v : v);
    scale = Number(abs(a) > abs(b) ? abs(a) : abs(b));
  } else {
    const a = Number(refLexeme);
    const b = Number(portLexeme);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
    diff = Math.abs(a - b);
    scale = Math.max(Math.abs(a), Math.abs(b));
  }
  if (tol.abs !== undefined && diff <= tol.abs) return true;
  return tol.rel !== undefined && diff <= tol.rel * scale;
}

/**
 * Compares two JSON documents token by token. Outside a tolerated path every lexeme,
 * number spelling included, must match exactly; whitespace between tokens is ignored.
 */
export function compareJsonLexical(
  referenceText: string,
  portText: string,
  tolerances: readonly ParityTolerance[],
): JsonCompareResult {
  const ref = tokenizeJson(referenceText);
  const port = tokenizeJson(portText);
  const applied = new Set<string>();
  const n = Math.min(ref.length, port.length);
  for (let i = 0; i < n; i += 1) {
    const a = ref[i]!;
    const b = port[i]!;
    if (a.kind === b.kind && a.lexeme === b.lexeme) continue;
    if (a.kind === 'number' && b.kind === 'number' && a.path === b.path) {
      const tol = matchTolerance(a.path, tolerances);
      if (tol && numbersWithin(a.lexeme, b.lexeme, tol)) {
        applied.add(tol.name);
        continue;
      }
      return {
        equal: false,
        applied: [...applied].sort(),
        first_diff: { path: a.path, reference: a.lexeme, port: b.lexeme, reason: tol ? 'outside tolerance "' + tol.name + '"' : 'number lexemes differ' },
      };
    }
    return {
      equal: false,
      applied: [...applied].sort(),
      first_diff: { path: a.path || '/', reference: a.lexeme.slice(0, 200), port: b.lexeme.slice(0, 200), reason: a.kind === b.kind ? a.kind + ' differs' : 'structure differs' },
    };
  }
  if (ref.length !== port.length) {
    const extra = (ref.length > port.length ? ref : port)[n]!;
    return { equal: false, applied: [...applied].sort(), first_diff: { path: extra.path || '/', reference: String(ref.length), port: String(port.length), reason: 'token counts differ' } };
  }
  return { equal: true, applied: [...applied].sort() };
}
