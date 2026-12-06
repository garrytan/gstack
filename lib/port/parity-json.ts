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

export interface JsonPathSegment {
  key: string;
  isArrayIndex: boolean;
}

export interface JsonToken {
  path: string;
  segments: readonly JsonPathSegment[];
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
    this.value('', [], 0);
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

  private value(path: string, segments: readonly JsonPathSegment[], depth: number): void {
    if (depth > MAX_JSON_DEPTH) this.fail('JSON nesting exceeds ' + MAX_JSON_DEPTH);
    const ch = this.text[this.pos];
    if (ch === '{') return this.object(path, segments, depth);
    if (ch === '[') return this.array(path, segments, depth);
    if (ch === '"') {
      this.tokens.push({ path, segments, kind: 'string', lexeme: this.stringLexeme() });
      return;
    }
    for (const lit of ['true', 'false', 'null']) {
      if (this.text.startsWith(lit, this.pos)) {
        this.pos += lit.length;
        this.tokens.push({ path, segments, kind: 'literal', lexeme: lit });
        return;
      }
    }
    NUMBER_RE.lastIndex = this.pos;
    const m = NUMBER_RE.exec(this.text);
    if (!m || m[0].length === 0) this.fail('unexpected token');
    this.pos += m![0].length;
    this.tokens.push({ path, segments, kind: 'number', lexeme: m![0] });
  }

  private object(path: string, segments: readonly JsonPathSegment[], depth: number): void {
    this.tokens.push({ path, segments, kind: 'begin_object', lexeme: '{' });
    this.pos += 1;
    this.skipWs();
    if (this.text[this.pos] === '}') {
      this.pos += 1;
      this.tokens.push({ path, segments, kind: 'end_object', lexeme: '}' });
      return;
    }
    for (;;) {
      this.skipWs();
      if (this.text[this.pos] !== '"') this.fail('expected an object key');
      const keyLexeme = this.stringLexeme();
      this.tokens.push({ path, segments, kind: 'key', lexeme: keyLexeme });
      this.skipWs();
      if (this.text[this.pos] !== ':') this.fail('expected ":" after an object key');
      this.pos += 1;
      this.skipWs();
      const key = escapePointerSegment(JSON.parse(keyLexeme) as string);
      this.value(path + '/' + key, [...segments, { key, isArrayIndex: false }], depth + 1);
      this.skipWs();
      const sep = this.text[this.pos];
      this.pos += 1;
      if (sep === '}') break;
      if (sep !== ',') this.fail('expected "," or "}" in an object');
    }
    this.tokens.push({ path, segments, kind: 'end_object', lexeme: '}' });
  }

  private array(path: string, segments: readonly JsonPathSegment[], depth: number): void {
    this.tokens.push({ path, segments, kind: 'begin_array', lexeme: '[' });
    this.pos += 1;
    this.skipWs();
    if (this.text[this.pos] === ']') {
      this.pos += 1;
      this.tokens.push({ path, segments, kind: 'end_array', lexeme: ']' });
      return;
    }
    for (let index = 0; ; index += 1) {
      this.skipWs();
      const key = String(index);
      this.value(path + '/' + key, [...segments, { key, isArrayIndex: true }], depth + 1);
      this.skipWs();
      const sep = this.text[this.pos];
      this.pos += 1;
      if (sep === ']') break;
      if (sep !== ',') this.fail('expected "," or "]" in an array');
    }
    this.tokens.push({ path, segments, kind: 'end_array', lexeme: ']' });
  }
}

/** Tokenizes JSON without ever converting a number lexeme, so 64-bit integers survive exactly. */
export function tokenizeJson(text: string): JsonToken[] {
  return new JsonLexer(text).run();
}

function invalid(pointer: string, message: string, source: string): never {
  throw new PortError('PORT_CONFIG_INVALID', pointer + ': ' + message + ' [source: ' + source + ']');
}

const CANONICAL_ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;

function segmentsOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  if (a === '*') return CANONICAL_ARRAY_INDEX_RE.test(b);
  if (b === '*') return CANONICAL_ARRAY_INDEX_RE.test(a);
  return false;
}

function patternsOverlap(a: string, b: string): boolean {
  const as = a.split('/');
  const bs = b.split('/');
  if (as.length !== bs.length) return false;
  return as.every((seg, i) => segmentsOverlap(seg, bs[i]!));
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
    if (typeof obj.expires !== 'string' || !isValidIsoDate(obj.expires)) invalid(pointer + '/expires', 'must be a valid calendar date YYYY-MM-DD', source);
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

export function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(value + 'T00:00:00Z');
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

function matchTolerance(segments: readonly JsonPathSegment[], tolerances: readonly ParityTolerance[]): ParityTolerance | null {
  for (const tol of tolerances) {
    const pat = tol.path.split('/').slice(1);
    if (pat.length !== segments.length) continue;
    if (pat.every((p, i) => (p === '*' ? segments[i]!.isArrayIndex : p === segments[i]!.key))) return tol;
  }
  return null;
}

interface ExactDecimal {
  mantissa: bigint;
  exp: number;
  digits: number;
}

function makeDecimal(mantissa: bigint, exp: number): ExactDecimal | null {
  if (mantissa === 0n) return { mantissa: 0n, exp: 0, digits: 1 };
  const neg = mantissa < 0n;
  let s = (neg ? -mantissa : mantissa).toString();
  let end = s.length;
  let shift = 0;
  while (end > 1 && s.charCodeAt(end - 1) === 48) {
    end -= 1;
    shift += 1;
  }
  const finalExp = exp + shift;
  if (!Number.isSafeInteger(finalExp)) return null;
  if (shift > 0) s = s.slice(0, end);
  return { mantissa: neg ? -BigInt(s) : BigInt(s), exp: finalExp, digits: s.length };
}

function parseExactDecimal(lexeme: string): ExactDecimal | null {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(lexeme);
  if (!m) return null;
  const sign = m[1]!;
  const frac = m[3] ?? '';
  const rawExp = m[4] ? Number(m[4]) : 0;
  if (!Number.isSafeInteger(rawExp)) return null;
  const exp = rawExp - frac.length;
  if (!Number.isSafeInteger(exp)) return null;
  const digits = (m[2]! + frac).replace(/^0+/, '');
  if (!digits) return { mantissa: 0n, exp: 0, digits: 1 };
  return makeDecimal(sign === '-' ? -BigInt(digits) : BigInt(digits), exp);
}

function absDecimal(d: ExactDecimal): ExactDecimal {
  return d.mantissa < 0n ? { mantissa: -d.mantissa, exp: d.exp, digits: d.digits } : d;
}

function cmpAbsDecimal(a: ExactDecimal, b: ExactDecimal): number {
  if (a.mantissa === 0n && b.mantissa === 0n) return 0;
  if (a.mantissa === 0n) return -1;
  if (b.mantissa === 0n) return 1;
  const magA = a.digits + a.exp;
  const magB = b.digits + b.exp;
  if (magA !== magB) return magA < magB ? -1 : 1;
  const minExp = Math.min(a.exp, b.exp);
  const absA = a.mantissa < 0n ? -a.mantissa : a.mantissa;
  const absB = b.mantissa < 0n ? -b.mantissa : b.mantissa;
  const sa = absA * (10n ** BigInt(a.exp - minExp));
  const sb = absB * (10n ** BigInt(b.exp - minExp));
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function numbersWithin(refLexeme: string, portLexeme: string, tol: ParityTolerance): boolean {
  const a = parseExactDecimal(refLexeme);
  const b = parseExactDecimal(portLexeme);
  if (!a || !b) return false;
  if (a.mantissa === b.mantissa && a.exp === b.exp) return true;
  const absTol = tol.abs !== undefined ? parseExactDecimal(String(tol.abs)) : null;
  const relTol = tol.rel !== undefined ? parseExactDecimal(String(tol.rel)) : null;
  const maxShift = Math.max(10_000, refLexeme.length + portLexeme.length + 100);
  if (a.mantissa !== 0n && b.mantissa !== 0n && Math.abs(a.exp - b.exp) > maxShift) {
    const hi = cmpAbsDecimal(a, b) >= 0 ? a : b;
    const hiAbs = absDecimal(hi);
    const sameSign = (a.mantissa < 0n) === (b.mantissa < 0n);
    if (absTol) {
      const cmp = cmpAbsDecimal(hiAbs, absTol);
      if (cmp < 0 || (cmp === 0 && sameSign)) return true;
    }
    if (relTol) {
      const one: ExactDecimal = { mantissa: 1n, exp: 0, digits: 1 };
      const cmp = cmpAbsDecimal(relTol, one);
      if (cmp > 0 || (cmp === 0 && sameSign)) return true;
    }
    return false;
  }
  const minExp = a.mantissa === 0n ? b.exp : b.mantissa === 0n ? a.exp : Math.min(a.exp, b.exp);
  const av = a.mantissa === 0n ? 0n : a.mantissa * (10n ** BigInt(a.exp - minExp));
  const bv = b.mantissa === 0n ? 0n : b.mantissa * (10n ** BigInt(b.exp - minExp));
  const diff = makeDecimal(av >= bv ? av - bv : bv - av, minExp);
  if (!diff) return false;
  if (absTol && cmpAbsDecimal(diff, absTol) <= 0) return true;
  if (!relTol) return false;
  const scale = cmpAbsDecimal(a, b) >= 0 ? absDecimal(a) : absDecimal(b);
  const limit = makeDecimal(relTol.mantissa * scale.mantissa, relTol.exp + scale.exp);
  return limit !== null && cmpAbsDecimal(diff, limit) <= 0;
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
      const tol = matchTolerance(a.segments, tolerances);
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
