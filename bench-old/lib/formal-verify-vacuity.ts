/**
 * Comment/string masking and static vacuous-proof cheat detectors for
 * Lean 4, Z3 (SMT-LIB2), and Kani (Rust).
 * Zero external dependencies (Node/Bun builtins only).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { VacuityViolation } from './formal-verify-types';

function buildLineStarts(src: string): number[] {
  const starts = [0];
  for (let i = 0; i < src.length; i += 1) {
    if (src.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineNumberAtOffset(lineStarts: readonly number[], index: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (lineStarts[mid]! <= index) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function skipSmtQuotedSymbol(s: string, pos: number): number {
  let i = pos + 1;
  while (i < s.length && s[i] !== '|') i += 1;
  return i < s.length ? i + 1 : i;
}

function stripNestedCommentsAndStrings(
  src: string,
  lineCh: string,
  blockA: string,
  blockB: string,
  maskStrings = true,
): string {
  const out = src.split('');
  let i = 0;
  let blockDepth = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (blockDepth > 0) {
      if (ch === blockA && next === blockB) { out[i] = ' '; out[i + 1] = ' '; blockDepth += 1; i += 2; continue; }
      if (ch === blockB && next === blockA) { out[i] = ' '; out[i + 1] = ' '; blockDepth -= 1; i += 2; continue; }
      if (ch !== '\n') out[i] = ' ';
      i += 1;
      continue;
    }
    if (ch === lineCh && next === lineCh) {
      while (i < src.length && src[i] !== '\n') { out[i] = ' '; i += 1; }
      continue;
    }
    if (ch === blockA && next === blockB) { out[i] = ' '; out[i + 1] = ' '; blockDepth = 1; i += 2; continue; }
    if (ch === '"') {
      if (maskStrings) out[i] = ' ';
      i += 1;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === '\\' && i + 1 < src.length) {
          if (maskStrings) { if (src[i] !== '\n') out[i] = ' '; if (src[i + 1] !== '\n') out[i + 1] = ' '; }
          i += 2;
          continue;
        }
        if (maskStrings && src[i] !== '\n') out[i] = ' ';
        i += 1;
      }
      if (i < src.length) { if (maskStrings) out[i] = ' '; i += 1; }
      continue;
    }
    i += 1;
  }
  return out.join('');
}

function stripLeanCommentsOnly(src: string): string {
  return stripNestedCommentsAndStrings(src, '-', '/', '-', false);
}

export function stripLeanCommentsAndStrings(src: string): string {
  return stripNestedCommentsAndStrings(src, '-', '/', '-');
}

export function stripRustCommentsAndStrings(src: string): string {
  return stripNestedCommentsAndStrings(src, '/', '/', '*');
}

/** Mask SMT-LIB2 line comments (;) and string literals ("..." with "" escapes) while preserving newlines and |...| quoted symbols. */
export function stripSmtCommentsAndStrings(src: string): string {
  const out = src.split('');
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '|') {
      i = skipSmtQuotedSymbol(src, i);
      continue;
    }
    if (ch === ';') {
      while (i < src.length && src[i] !== '\n') { out[i] = ' '; i += 1; }
      continue;
    }
    if (ch === '"') {
      out[i] = ' '; i += 1;
      while (i < src.length) {
        if (src[i] === '"' && src[i + 1] === '"') { out[i] = ' '; out[i + 1] = ' '; i += 2; continue; }
        if (src[i] === '"') { out[i] = ' '; i += 1; break; }
        if (src[i] !== '\n') out[i] = ' ';
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return out.join('');
}

interface TopLevelSexpr {
  head: string;
  body: string;
  prevEnd: number;
  start: number;
  end: number;
  raw: string;
}

function parseTopLevelSexprs(src: string, stripped: string): TopLevelSexpr[] {
  const sexprs: TopLevelSexpr[] = [];
  let i = 0;
  while (i < stripped.length) {
    if (stripped[i] === '|') { i = skipSmtQuotedSymbol(stripped, i); continue; }
    if (stripped[i] !== '(') { i += 1; continue; }
    const start = i;
    let depth = 0;
    while (i < stripped.length) {
      if (stripped[i] === '|') { i = skipSmtQuotedSymbol(stripped, i); continue; }
      if (stripped[i] === '(') depth += 1;
      else if (stripped[i] === ')') {
        depth -= 1;
        if (depth === 0) {
          const end = i + 1;
          const inner = stripped.slice(start + 1, end - 1).trim();
          const m = inner.match(/^(\|[^|]*\||[^\s():]+)(?:\s*([\s\S]*))?$/);
          sexprs.push({ head: m ? m[1]! : '', body: m && m[2] ? m[2].trim() : '', prevEnd: sexprs.length > 0 ? sexprs[sexprs.length - 1]!.end : 0, start, end, raw: src.slice(start, end) });
          i = end;
          break;
        }
      }
      i += 1;
    }
    if (depth > 0) break;
  }
  return sexprs;
}

export interface LeanDeclSpan {
  kind: 'proof' | 'axiom' | 'other';
  name: string | null;
  qualifiedName: string | null;
  isPrivate: boolean;
  startLine: number;
  endLine: number;
}

export interface LeanScanResult {
  axioms: Array<{ name: string; qualifiedName: string; line: number }>;
  proofSpans: LeanDeclSpan[];
  allSpans: LeanDeclSpan[];
}

const LEAN_MODIFIERS = new Set(['private', 'protected', 'noncomputable', 'unsafe', 'local', 'scoped', 'partial', 'nonrec']);
const LEAN_SCOPED_PREFIX_DECLS = new Set(['set_option', 'open', 'attribute', 'universe', 'universes', 'variable', 'variables']);
const LEAN_SYNTAX_DECLS = new Set(['macro', 'macro_rules', 'syntax', 'elab', 'elab_rules']);
const LEAN_OTHER_DECLS = new Set([
  'def', 'abbrev', 'structure', 'inductive', 'class', 'instance', 'opaque', 'constant',
  ...LEAN_SYNTAX_DECLS, 'notation', 'infix', 'infixl', 'infixr',
  'prefix', 'postfix', 'import', ...LEAN_SCOPED_PREFIX_DECLS,
  'export', 'deriving', 'initialize', 'builtin_initialize', 'declare_syntax_cat',
]);

function readLeanIdent(src: string, pos: number, sameLineOnly = false): { ident: string; next: number } | null {
  let i = pos;
  while (i < src.length && (sameLineOnly ? src[i] === ' ' || src[i] === '\t' || src[i] === '\r' : /\s/.test(src[i]!))) i += 1;
  if (i >= src.length || (sameLineOnly && src[i] === '\n')) return null;
  if (src[i] === '«') {
    const end = src.indexOf('»', i + 1);
    if (end > i) return { ident: src.slice(i, end + 1), next: end + 1 };
    return null;
  }
  const start = i;
  while (i < src.length && !/[\s:({[\]}=,@;#]/.test(src[i]!)) i += 1;
  if (i === start) return null;
  const ident = src.slice(start, i).replace(/\.+$/, '');
  return ident ? { ident, next: i } : null;
}

function skipBalancedBrackets(src: string, pos: number): number {
  let depth = 0;
  let i = pos;
  while (i < src.length) {
    if (src[i] === '[') depth += 1;
    else if (src[i] === ']') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return i;
}

/**
 * Scan comment/string-stripped Lean 4 source across newlines for axiom declarations
 * (including @[attr] prefixes and Unicode/guillemet names) and theorem/lemma/example spans.
 */
export function scanLeanDeclarations(src: string): LeanScanResult {
  const stripped = stripLeanCommentsAndStrings(src);
  const totalLines = stripped.split('\n').length;
  const axioms: Array<{ name: string; qualifiedName: string; line: number }> = [];
  const rawDecls: Array<{ kind: 'proof' | 'axiom' | 'other'; name: string | null; qualifiedName: string | null; isPrivate: boolean; startLine: number }> = [];
  const scopes: Array<{ kind: 'namespace' | 'section'; name: string | null }> = [];
  const qualify = (name: string): string => {
    if (name.startsWith('_root_.')) return name.slice('_root_.'.length);
    const ns = scopes.filter((s) => s.kind === 'namespace' && s.name).map((s) => s.name!);
    return ns.length > 0 ? `${ns.join('.')}.${name}` : name;
  };
  let i = 0, line = 1, parenDepth = 0, atLineStart = true, pendingHeader = false, sawPrivate = false, inScopedPrefix = false;

  while (i < stripped.length) {
    const ch = stripped[i]!;
    if (ch === '\n') { line += 1; i += 1; atLineStart = true; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r') { i += 1; continue; }
    if (parenDepth === 0 && (atLineStart || pendingHeader)) {
      if (ch === '#') {
        rawDecls.push({ kind: 'other', name: null, qualifiedName: null, isPrivate: false, startLine: line });
        atLineStart = false; pendingHeader = false; sawPrivate = false; inScopedPrefix = false; i += 1; continue;
      }
      if (ch === '@' && stripped[i + 1] === '[') {
        const end = skipBalancedBrackets(stripped, i + 1);
        for (let k = i; k < end; k += 1) if (stripped[k] === '\n') line += 1;
        i = end; atLineStart = false; pendingHeader = true; continue;
      }
      const tok = readLeanIdent(stripped, i);
      if (tok) {
        const w = tok.ident;
        if (LEAN_MODIFIERS.has(w)) {
          if (w === 'private') sawPrivate = true;
          i = tok.next; atLineStart = false; pendingHeader = true; continue;
        }
        const reset = (scoped = false) => { atLineStart = false; pendingHeader = false; sawPrivate = false; inScopedPrefix = scoped; };
        if (w === 'mutual') {
          scopes.push({ kind: 'section', name: null });
          rawDecls.push({ kind: 'other', name: null, qualifiedName: null, isPrivate: false, startLine: line });
          i = tok.next; reset(); continue;
        }
        if (w === 'namespace' || w === 'section') {
          const id = readLeanIdent(stripped, tok.next, w === 'section');
          scopes.push({ kind: w, name: id ? id.ident : null });
          rawDecls.push({ kind: 'other', name: null, qualifiedName: null, isPrivate: false, startLine: line });
          i = id ? id.next : tok.next;
          for (let k = tok.next; k < i; k += 1) if (stripped[k] === '\n') line += 1;
          reset(); continue;
        }
        if (w === 'end') {
          if (scopes.length > 0) scopes.pop();
          rawDecls.push({ kind: 'other', name: null, qualifiedName: null, isPrivate: false, startLine: line });
          i = tok.next; reset(); continue;
        }
        if (w === 'axiom' || w === 'theorem' || w === 'lemma') {
          const id = readLeanIdent(stripped, tok.next);
          const name = id ? id.ident : null;
          const qual = name ? qualify(name) : null;
          if (w === 'axiom' && name && qual) axioms.push({ name, qualifiedName: qual, line });
          rawDecls.push({ kind: w === 'axiom' ? 'axiom' : 'proof', name, qualifiedName: qual, isPrivate: sawPrivate, startLine: line });
          i = id ? id.next : tok.next;
          for (let k = tok.next; k < i; k += 1) if (stripped[k] === '\n') line += 1;
          reset(); continue;
        }
        if (w === 'example' || LEAN_OTHER_DECLS.has(w)) {
          rawDecls.push({ kind: w === 'example' ? 'proof' : 'other', name: null, qualifiedName: null, isPrivate: sawPrivate, startLine: line });
          i = tok.next; reset(LEAN_SCOPED_PREFIX_DECLS.has(w)); continue;
        }
      }
      pendingHeader = false;
      sawPrivate = false;
    }

    if (parenDepth === 0 && inScopedPrefix && ch === 'i' && stripped[i + 1] === 'n') {
      const prev = i > 0 ? stripped[i - 1]! : ' ';
      const next = i + 2 < stripped.length ? stripped[i + 2]! : ' ';
      if (/[\s)\]}]/.test(prev) && /[\s\n]/.test(next)) {
        inScopedPrefix = false;
        pendingHeader = true;
        atLineStart = false;
        i += 2;
        continue;
      }
    }

    if (ch === '(' || ch === '[' || ch === '{') parenDepth += 1;
    else if ((ch === ')' || ch === ']' || ch === '}') && parenDepth > 0) parenDepth -= 1;
    atLineStart = false;
    i += 1;
  }

  const allSpans: LeanDeclSpan[] = rawDecls.map((d, idx) => ({
    ...d,
    endLine: idx + 1 < rawDecls.length ? Math.max(d.startLine, rawDecls[idx + 1]!.startLine - 1) : totalLines,
  }));
  const proofSpans = allSpans.filter((s) => s.kind === 'proof');
  return { axioms, proofSpans, allSpans };
}

export interface LeanAxiomProbePlan {
  source: string | null;
  targets: string[];
  uncoveredCount: number;
}

export function planLeanAxiomProbe(src: string): LeanAxiomProbePlan {
  const scan = scanLeanDeclarations(src);
  const targets: string[] = [];
  let uncoveredCount = 0;
  for (const s of scan.proofSpans) {
    if (s.qualifiedName && !(s.isPrivate && s.qualifiedName.includes('.'))) {
      targets.push(s.isPrivate ? s.name! : `_root_.${s.qualifiedName!}`);
    } else {
      uncoveredCount += 1;
    }
  }
  const unique = [...new Set(targets)];
  if (unique.length === 0) return { source: null, targets: [], uncoveredCount };
  const source = `${src.trimEnd()}\n\n${unique.map((n) => `#print axioms ${n}`).join('\n')}\n`;
  return { source, targets: unique, uncoveredCount };
}

export function buildLeanAxiomCheckSource(src: string): string | null {
  return planLeanAxiomProbe(src).source;
}

export function checkLeanStaticVacuity(src: string, allowedAxioms: ReadonlySet<string>): VacuityViolation[] {
  const stripped = stripLeanCommentsAndStrings(src);
  const lineStarts = buildLineStarts(stripped);
  const violations: VacuityViolation[] = [];

  for (const m of stripped.matchAll(/\b(sorry|admit|(?:Lean\.Elab\.)?admitGoal)\b/g)) {
    const line = lineNumberAtOffset(lineStarts, m.index ?? 0);
    violations.push({ code: 'LEAN_SORRY', line, message: `Lean spec uses '${m[1]}' at line ${line}; incomplete proofs cannot pass` });
  }
  for (const m of stripped.matchAll(/(#exit\b|\bIO\.Process\.exit\b|\b(?:debug\.)?skipKernelTC\b|\b(?:command_elab|elabPrintAxioms)\b)/g)) {
    const line = lineNumberAtOffset(lineStarts, m.index ?? 0);
    violations.push({ code: 'LEAN_AXIOM_PROBE_FAILED', line, message: `Lean spec uses forbidden directive '${m[1]}' at line ${line} that can bypass proof or axiom checks` });
  }
  const commentLines = stripLeanCommentsOnly(src).split('\n');
  const strippedLines = stripped.split('\n');

  for (const m of stripped.matchAll(/\b(native_decide|Lean\.ofReduceBool|ofReduceBool|Lean\.trustCompiler|trustCompiler)\b/g)) {
    const token = m[1]!;
    const axName = token.includes('trustCompiler') ? 'Lean.trustCompiler' : 'Lean.ofReduceBool';
    if (!allowedAxioms.has(axName) && !allowedAxioms.has(token)) {
      const line = lineNumberAtOffset(lineStarts, m.index ?? 0);
      violations.push({
        code: 'LEAN_UNALLOWLISTED_AXIOM',
        line,
        detail: axName,
        message: `Lean spec uses '${token}' (depends on ${axName}) at line ${line}; pass --allow-axiom ${axName} to permit`,
      });
    }
  }

  const scan = scanLeanDeclarations(src);
  for (const span of scan.allSpans) {
    const spanStripped = strippedLines.slice(span.startLine - 1, span.endLine).join('\n');
    if (/^(?:\s*(?:@\[[^\]]*\]|private|protected|local|scoped|noncomputable|unsafe|partial|nonrec)\b)*\s*(?:syntax|macro|macro_rules|elab|elab_rules)\b/.test(spanStripped)) {
      const spanWithStrings = commentLines.slice(span.startLine - 1, span.endLine).join('\n');
      if (/(?:#print|printAxioms|PrintAxioms|Parser\.Command\.print)/.test(spanWithStrings)) {
        violations.push({
          code: 'LEAN_AXIOM_PROBE_FAILED',
          line: span.startLine,
          message: `Lean spec defines custom syntax/macro/elab referencing #print axioms at line ${span.startLine}`,
        });
      }
    }
  }
  for (const ax of scan.axioms) {
    if (!allowedAxioms.has(ax.name) && !allowedAxioms.has(ax.qualifiedName)) {
      violations.push({
        code: 'LEAN_UNALLOWLISTED_AXIOM',
        line: ax.line,
        detail: ax.name,
        message: `Lean spec declares unallowlisted axiom '${ax.name}' at line ${ax.line} (pass --allow-axiom ${ax.name} to permit)`,
      });
    }
  }

  if (scan.proofSpans.length === 0) {
    violations.push({
      code: 'LEAN_NO_PROOF_OBLIGATIONS',
      message: 'Lean spec contains no theorem, lemma, or example proof obligation',
    });
  }

  return violations;
}

function normalizeSexprText(s: string): string {
  return s
    .split(/(\|[^|]*\|)/g)
    .map((part, idx) => (idx % 2 === 1 ? part : part.replace(/\s+/g, ' ').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')')))
    .join('')
    .trim();
}

/** Recursively strip SMT-LIB2 (! term :attr val ...) annotation wrappers. */
function unwrapSmtAnnotation(text: string): string {
  let cur = normalizeSexprText(text);
  for (let guard = 0; guard < 16; guard += 1) {
    if (!/^\(!(?=\s|\()/.test(cur)) break;
    const inner = cur.slice(2, cur.endsWith(')') ? -1 : cur.length).trim();
    const items = parseSmtListItems(`(${inner})`, false);
    if (items.length === 0) break;
    cur = normalizeSexprText(items[0]!);
  }
  return cur;
}

export function parseSmtListItems(body: string, unwrap = true): string[] {
  const trimmed = body.trim();
  if (!trimmed.startsWith('(') || !trimmed.endsWith(')')) return [];
  const inner = trimmed.slice(1, -1);
  const items: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /\s/.test(inner[i]!)) i += 1;
    if (i >= inner.length) break;
    const prev = i;
    if (inner[i] === '(') {
      const start = i;
      let depth = 0;
      while (i < inner.length) {
        if (inner[i] === '|') { i = skipSmtQuotedSymbol(inner, i); continue; }
        if (inner[i] === '(') depth += 1;
        else if (inner[i] === ')') { depth -= 1; if (depth === 0) { i += 1; break; } }
        i += 1;
      }
      const slice = inner.slice(start, i);
      items.push(unwrap ? unwrapSmtAnnotation(slice) : slice);
    } else if (inner[i] === '|') {
      const start = i;
      i = skipSmtQuotedSymbol(inner, i);
      items.push(inner.slice(start, i));
    } else if (inner[i] === ')') {
      i += 1;
    } else {
      const start = i;
      while (i < inner.length && !/[\s()|]/.test(inner[i]!)) i += 1;
      if (i > start) items.push(inner.slice(start, i));
    }
    if (i <= prev) i = prev + 1;
  }
  return items;
}

export function countZ3CheckSats(src: string): number {
  const stripped = stripSmtCommentsAndStrings(src);
  const sexprs = parseTopLevelSexprs(src, stripped);
  return sexprs.filter((s) => s.head === 'check-sat' || s.head === 'check-sat-assuming').length;
}

const Z3_FORBIDDEN_OPTION_RE =
  /:(?:regular[-_]output[-_]channel|diagnostic[-_]output[-_]channel|print[-_]success|trace(?:[-_]file[-_]name)?|smtlib2[-_]log|dot[-_]proof[-_]file|proof[-_]file|log[-_]file|output[-_]file)\b/i;

export function checkZ3StaticVacuity(src: string): VacuityViolation[] {
  const stripped = stripSmtCommentsAndStrings(src);
  const lineStarts = buildLineStarts(src);
  const sexprs = parseTopLevelSexprs(src, stripped);
  const violations: VacuityViolation[] = [];

  let lastCheckIdx = -1;
  for (let idx = 0; idx < sexprs.length; idx += 1) {
    const h = sexprs[idx]!.head;
    if (h === 'check-sat' || h === 'check-sat-assuming') lastCheckIdx = idx;
  }
  if (lastCheckIdx < 0) {
    violations.push({ code: 'Z3_MISSING_CHECK_SAT', message: 'SMT-LIB2 spec has no (check-sat) command' });
  }

  for (let idx = 0; idx < sexprs.length; idx += 1) {
    const s = sexprs[idx]!;
    const line = lineNumberAtOffset(lineStarts, s.start);
    if (s.head === 'echo') {
      violations.push({ code: 'Z3_OUTPUT_SPOOF_COMMAND', line, message: `SMT-LIB2 spec uses (echo ...) at line ${line}, which can spoof solver output` });
    } else if (s.head === 'exit' && idx < lastCheckIdx) {
      violations.push({ code: 'Z3_OUTPUT_SPOOF_COMMAND', line, message: `SMT-LIB2 spec calls (exit) at line ${line} before the final (check-sat)` });
    } else if (s.head === 'set-option' && Z3_FORBIDDEN_OPTION_RE.test(s.body)) {
      violations.push({ code: 'Z3_OUTPUT_SPOOF_COMMAND', line, message: `SMT-LIB2 spec sets forbidden output/file option at line ${line}` });
    } else if (s.head === 'include') {
      violations.push({ code: 'Z3_UNSUPPORTED_INCLUDE', line, message: `SMT-LIB2 (include ...) at line ${line} is rejected in v1 single-file verification` });
    } else if (s.head === 'check-sat-assuming') {
      const lits = parseSmtListItems(s.body);
      const litSet = new Set(lits);
      if (lits.some((l) => l === 'false' || l === '(not true)' || (!l.startsWith('(not ') && litSet.has(`(not ${l})`)))) {
        violations.push({ code: 'Z3_VACUOUS_ASSUMING', line, message: `SMT-LIB2 (check-sat-assuming ...) at line ${line} passes false or contradictory literals` });
      }
    }
  }

  const asserts = sexprs.filter((s) => s.head === 'assert');
  if (asserts.length === 0) {
    violations.push({ code: 'Z3_NO_ASSERTIONS', message: 'SMT-LIB2 spec has zero (assert ...) statements' });
  }
  for (const a of asserts) {
    const normalized = unwrapSmtAnnotation(a.body);
    if (normalized === 'false' || normalized === '(not true)') {
      const line = lineNumberAtOffset(lineStarts, a.start);
      violations.push({ code: 'Z3_ASSERT_FALSE', line, message: `SMT-LIB2 spec directly asserts '${normalized}' at line ${line}, making unsat vacuous` });
    }
  }

  return violations;
}

/** Extract :named symbols from top-level SMT-LIB2 (! term :named <sym> ...) annotations on comment/string-stripped body. */
function extractSmtNamedGoalAnnotation(strippedBody: string): boolean {
  let cur = normalizeSexprText(strippedBody);
  for (let guard = 0; guard < 16; guard += 1) {
    if (!/^\(!(?=\s|\()/.test(cur)) break;
    const inner = cur.slice(2, cur.endsWith(')') ? -1 : cur.length).trim();
    const items = parseSmtListItems(`(${inner})`, false);
    if (items.length < 2) break;
    for (let k = 1; k + 1 < items.length; k += 1) {
      if (items[k] === ':named' && !items[k + 1]!.startsWith(':') && /(?:prop|inv|goal)/i.test(items[k + 1]!)) return true;
    }
    cur = normalizeSexprText(items[0]!);
  }
  return false;
}

function findExplicitGoalAsserts(forms: TopLevelSexpr[], src: string): number[] {
  const marked: number[] = [];
  for (let i = 0; i < forms.length; i += 1) {
    const form = forms[i]!;
    if (form.head !== 'assert') continue;
    const gap = src.slice(form.prevEnd, form.start);
    if (/;\s*@(?:property|invariant|goal)\b/i.test(gap) || extractSmtNamedGoalAnnotation(form.body)) {
      marked.push(i);
    }
  }
  return marked;
}

function findGoalAssert(forms: TopLevelSexpr[], src: string): { index: number; ambiguous: boolean } {
  const assertIndices: number[] = [];
  for (let i = 0; i < forms.length; i += 1) if (forms[i]!.head === 'assert') assertIndices.push(i);
  if (assertIndices.length === 0) return { index: -1, ambiguous: false };
  const marked = findExplicitGoalAsserts(forms, src);
  if (marked.length === 1) return { index: marked[0]!, ambiguous: false };
  if (marked.length > 1) return { index: -1, ambiguous: true };
  const lastIdx = assertIndices[assertIndices.length - 1]!;
  if (/^\(\s*not\b/.test(unwrapSmtAnnotation(forms[lastIdx]!.body))) return { index: lastIdx, ambiguous: false };
  return { index: -1, ambiguous: false };
}

function parseExactStackCount(body: string): number | null {
  const t = body.trim();
  if (!t) return 1;
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : null;
}

const MAX_Z3_PROBES = 64;
const MAX_Z3_PROBE_TOTAL_BYTES = 4 * 1024 * 1024;

export interface Z3AssumptionProbePlan {
  probes: string[];
  hasUnprobedScope: boolean;
}

/**
 * Derive assumption-only SMT-LIB2 probes for EVERY (check-sat) / (check-sat-assuming)
 * scope by simulating the SMT-LIB2 push/pop/reset frame stack under a strict memory cap.
 */
export function planZ3AssumptionProbes(src: string): Z3AssumptionProbePlan {
  const stripped = stripSmtCommentsAndStrings(src);
  const sexprs = parseTopLevelSexprs(src, stripped);
  const dropHeads = new Set(['check-sat', 'check-sat-assuming', 'get-model', 'get-unsat-core', 'get-value', 'exit', 'echo']);
  let frames: TopLevelSexpr[][] = [[]];
  const probes: string[] = [];
  const seen = new Set<string>();
  let totalProbeBytes = 0;
  let hasUnprobedScope = false;

  const emitProbe = (forms: TopLevelSexpr[], checkCmd = '(check-sat)', allowNoAsserts = false) => {
    const kept = forms.filter((f) => !dropHeads.has(f.head));
    if (!allowNoAsserts && !kept.some((f) => f.head === 'assert')) return;
    const estBytes = kept.reduce((sum, f) => sum + f.raw.length + 1, 0) + checkCmd.length + 1;
    if (probes.length >= MAX_Z3_PROBES || totalProbeBytes + estBytes > MAX_Z3_PROBE_TOTAL_BYTES) {
      hasUnprobedScope = true;
      return;
    }
    const text = [...kept.map((f) => f.raw), checkCmd].join('\n') + '\n';
    if (!seen.has(text)) {
      seen.add(text);
      totalProbeBytes += text.length;
      probes.push(text);
    }
  };

  for (const s of sexprs) {
    if (s.head === 'push') {
      const n = parseExactStackCount(s.body);
      if (n === null || frames.length + n > 64) { hasUnprobedScope = true; continue; }
      for (let k = 0; k < n; k += 1) frames.push([]);
      continue;
    }
    if (s.head === 'pop') {
      const n = parseExactStackCount(s.body);
      if (n === null || n >= frames.length) { hasUnprobedScope = true; continue; }
      for (let k = 0; k < n; k += 1) frames.pop();
      continue;
    }
    if (s.head === 'reset') { frames = [[]]; continue; }
    if (s.head === 'reset-assertions') { frames = [frames[0]!.filter((f) => f.head !== 'assert')]; continue; }
    if (s.head === 'check-sat' || s.head === 'check-sat-assuming') {
      const isAssuming = s.head === 'check-sat-assuming';
      const assumingLits = isAssuming ? parseSmtListItems(s.body) : [];
      const probeCmd = isAssuming && assumingLits.length > 0 ? s.raw : '(check-sat)';
      const active = frames.flat();
      const explicitMarked = findExplicitGoalAsserts(active, src);
      if (explicitMarked.length > 1) {
        hasUnprobedScope = true;
      } else if (explicitMarked.length === 1) {
        emitProbe(active.filter((_, idx) => idx !== explicitMarked[0]!), probeCmd, isAssuming && assumingLits.length > 0);
      } else {
        const outerForms = frames.slice(0, -1).flat();
        const innerForms = frames[frames.length - 1]!;
        const outerHasAssert = outerForms.some((f) => f.head === 'assert');
        const innerAsserts = innerForms.filter((f) => f.head === 'assert');
        if (frames.length > 1 && outerHasAssert && innerAsserts.length > 0) {
          if (innerAsserts.length >= 2) {
            const innerGoal = findGoalAssert(innerForms, src);
            if (innerGoal.index >= 0) emitProbe([...outerForms, ...innerForms.filter((_, idx) => idx !== innerGoal.index)], probeCmd);
            else hasUnprobedScope = true;
          } else {
            emitProbe([...outerForms, ...innerForms.filter((f) => f.head !== 'assert')], probeCmd);
          }
        } else {
          const assertCount = active.filter((f) => f.head === 'assert').length;
          if (assertCount >= 2) {
            const goal = findGoalAssert(active, src);
            if (goal.index >= 0) emitProbe(active.filter((_, idx) => idx !== goal.index), probeCmd);
            else if (!goal.ambiguous && isAssuming && assumingLits.length === 1) emitProbe(active, '(check-sat)');
            else hasUnprobedScope = true;
          } else if (isAssuming && assertCount === 1) {
            const goal = findGoalAssert(active, src);
            if (assumingLits.length === 1) {
              if (goal.index >= 0) emitProbe(active.filter((_, idx) => idx !== goal.index), probeCmd, true);
              else emitProbe(active, '(check-sat)');
            } else if (assumingLits.length >= 2) {
              if (goal.index >= 0) emitProbe(active.filter((_, idx) => idx !== goal.index), probeCmd, true);
              else hasUnprobedScope = true;
            }
          }
        }
      }
      continue;
    }
    if (!dropHeads.has(s.head)) frames[frames.length - 1]!.push(s);
  }
  return { probes, hasUnprobedScope };
}

export function extractZ3AssumptionProbes(src: string): string[] {
  return planZ3AssumptionProbes(src).probes;
}

export function extractZ3AssumptionOnlySpec(src: string): string | null {
  return extractZ3AssumptionProbes(src)[0] ?? null;
}

export function checkKaniStaticVacuity(src: string): VacuityViolation[] {
  const stripped = stripRustCommentsAndStrings(src);
  const lineStarts = buildLineStarts(stripped);
  const violations: VacuityViolation[] = [];
  for (const m of stripped.matchAll(/\b(?:kani::)?assume\s*\(\s*false\s*\)/g)) {
    const line = lineNumberAtOffset(lineStarts, m.index ?? 0);
    violations.push({
      code: 'KANI_ASSUME_FALSE',
      line,
      message: `Rust/Kani spec contains assume(false) at line ${line}, making verification vacuous`,
    });
  }
  return violations;
}

function fileDeclaresRustMod(filePath: string, modName: string): boolean {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(modName) || !fs.existsSync(filePath)) return false;
  try {
    const stripped = stripRustCommentsAndStrings(fs.readFileSync(filePath, 'utf8'));
    const re = new RegExp(`\\bmod\\s+${modName}\\s*;`);
    return re.test(stripped);
  } catch {
    return false;
  }
}

function parseCargoTargets(crateDir: string): { libPath: string | null; explicitTargets: Set<string>; autobins: boolean; autotests: boolean } {
  const explicitTargets = new Set<string>();
  let libPath: string | null = null, autobins = true, autotests = true, section = '';
  const cargoTomlPath = path.join(crateDir, 'Cargo.toml');
  if (!fs.existsSync(cargoTomlPath)) return { libPath, explicitTargets, autobins, autotests };
  for (const rawLine of fs.readFileSync(cargoTomlPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const sec = line.match(/^\[\[?([^\]]+)\]?\]$/);
    if (sec) { section = sec[1]!.trim(); continue; }
    if (section === 'package') {
      if (/^autobins\s*=\s*false\b/.test(line)) autobins = false;
      if (/^autotests\s*=\s*false\b/.test(line)) autotests = false;
    } else if (section === 'lib' || section === 'bin' || section === 'test' || section === 'example' || section === 'bench') {
      const pm = line.match(/^path\s*=\s*["']([^"']+)["']/);
      if (pm) {
        const norm = pm[1]!.replace(/\\/g, '/').replace(/^\.\//, '');
        explicitTargets.add(norm);
        if (section === 'lib') libPath = norm;
      }
    }
  }
  return { libPath, explicitTargets, autobins, autotests };
}

function isRustSourceLinkedInCrate(crateDir: string, relPosix: string): boolean {
  const { libPath, explicitTargets, autobins, autotests } = parseCargoTargets(crateDir);
  if (explicitTargets.has(relPosix)) return true;
  if (relPosix === 'src/lib.rs' && libPath === null) return true;
  if (autobins && (relPosix === 'src/main.rs' || /^src\/bin\/[^/]+\.rs$/.test(relPosix) || /^src\/bin\/[^/]+\/main\.rs$/.test(relPosix))) return true;
  if (autotests && (/^tests\/[^/]+\.rs$/.test(relPosix) || /^tests\/[^/]+\/main\.rs$/.test(relPosix))) return true;
  if (!relPosix.startsWith('src/') || !relPosix.endsWith('.rs')) return false;
  const parts = relPosix.slice(4).split('/');
  const isMod = parts[parts.length - 1] === 'mod.rs' && parts.length >= 2;
  const modName = isMod ? parts[parts.length - 2]! : parts[parts.length - 1]!.replace(/\.rs$/, '');
  const parentParts = isMod ? parts.slice(0, -2) : parts.slice(0, -1);
  if (parentParts.length === 0) {
    const activeLib = path.join(crateDir, ...(libPath ?? 'src/lib.rs').split('/'));
    return fileDeclaresRustMod(activeLib, modName) || (autobins && fileDeclaresRustMod(path.join(crateDir, 'src', 'main.rs'), modName));
  }
  const parentBase = path.join(crateDir, 'src', ...parentParts);
  const directLinked = fileDeclaresRustMod(`${parentBase}.rs`, modName) || fileDeclaresRustMod(path.join(parentBase, 'mod.rs'), modName);
  if (!directLinked) return false;
  const parentRel = fs.existsSync(`${parentBase}.rs`) ? `src/${parentParts.join('/')}.rs` : `src/${parentParts.join('/')}/mod.rs`;
  return isRustSourceLinkedInCrate(crateDir, parentRel);
}

/** Verify that a .rs file passed to cargo-kani crate mode defines the requested #[kani::proof] harness AND is linked into the crate. */
export function verifyKaniCrateSpecLinkage(
  specAbsPath: string,
  specSrc: string,
  crateDir: string,
  harnessName: string,
): { ok: true } | { ok: false; code: string; message: string } {
  const relPosix = path.relative(crateDir, specAbsPath).split(path.sep).join('/');
  const stripped = stripRustCommentsAndStrings(specSrc);
  const proofFnRe =
    /#\[\s*(?:cfg_attr\s*\([^)]*,\s*)?(?:kani::)?proof\b[^\]]*\](?:\s*#\[[^\]]*\])*\s*(?:(?:pub(?:\s*\([^)]*\))?|async|unsafe|const|extern(?:\s+"[^"]*")?)\s+)*fn\s+([A-Za-z_]\w*)\b/g;
  const harnesses = new Set<string>();
  for (const m of stripped.matchAll(proofFnRe)) {
    if (m[1]) harnesses.add(m[1]);
  }
  if (!harnesses.has(harnessName)) {
    return {
      ok: false,
      code: 'KANI_HARNESS_NOT_IN_SPEC',
      message: `harness '${harnessName}' is not declared with #[kani::proof] in '${relPosix}'`,
    };
  }
  if (!isRustSourceLinkedInCrate(crateDir, relPosix)) {
    return {
      ok: false,
      code: 'KANI_SPEC_NOT_IN_CRATE',
      message: `'${relPosix}' is not linked into the Cargo crate at '${crateDir}'; link the module from the crate root or Cargo.toml`,
    };
  }
  return { ok: true };
}
