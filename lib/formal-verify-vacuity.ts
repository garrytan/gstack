/**
 * Comment/string masking and static vacuous-proof cheat detectors for
 * Lean 4, Z3 (SMT-LIB2), and Kani (Rust).
 * Zero external dependencies (Node/Bun builtins only).
 */
import type { VacuityViolation } from './formal-verify-types';

function lineNumberAt(src: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < src.length; i += 1) {
    if (src.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/** Mask Lean line comments (--), nested block comments (/- ... -/), and string literals while preserving newlines. */
export function stripLeanCommentsAndStrings(src: string): string {
  const out = src.split('');
  let i = 0;
  let blockDepth = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (blockDepth > 0) {
      if (ch === '/' && next === '-') {
        out[i] = ' ';
        out[i + 1] = ' ';
        blockDepth += 1;
        i += 2;
        continue;
      }
      if (ch === '-' && next === '/') {
        out[i] = ' ';
        out[i + 1] = ' ';
        blockDepth -= 1;
        i += 2;
        continue;
      }
      if (ch !== '\n') out[i] = ' ';
      i += 1;
      continue;
    }
    if (ch === '-' && next === '-') {
      while (i < src.length && src[i] !== '\n') {
        out[i] = ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '-') {
      out[i] = ' ';
      out[i + 1] = ' ';
      blockDepth = 1;
      i += 2;
      continue;
    }
    if (ch === '"') {
      out[i] = ' ';
      i += 1;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === '\\' && i + 1 < src.length) {
          if (src[i] !== '\n') out[i] = ' ';
          if (src[i + 1] !== '\n') out[i + 1] = ' ';
          i += 2;
          continue;
        }
        if (src[i] !== '\n') out[i] = ' ';
        i += 1;
      }
      if (i < src.length) {
        out[i] = ' ';
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return out.join('');
}

/** Mask SMT-LIB2 line comments (;) and string literals ("..." with "" escapes) while preserving newlines. */
export function stripSmtCommentsAndStrings(src: string): string {
  const out = src.split('');
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === ';') {
      while (i < src.length && src[i] !== '\n') {
        out[i] = ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '"') {
      out[i] = ' ';
      i += 1;
      while (i < src.length) {
        if (src[i] === '"' && src[i + 1] === '"') {
          out[i] = ' ';
          out[i + 1] = ' ';
          i += 2;
          continue;
        }
        if (src[i] === '"') {
          out[i] = ' ';
          i += 1;
          break;
        }
        if (src[i] !== '\n') out[i] = ' ';
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return out.join('');
}

// Mask Rust line comments, nested block comments, and double-quoted string literals while preserving newlines.
export function stripRustCommentsAndStrings(src: string): string {
  const out = src.split('');
  let i = 0;
  let blockDepth = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (blockDepth > 0) {
      if (ch === '/' && next === '*') {
        out[i] = ' ';
        out[i + 1] = ' ';
        blockDepth += 1;
        i += 2;
        continue;
      }
      if (ch === '*' && next === '/') {
        out[i] = ' ';
        out[i + 1] = ' ';
        blockDepth -= 1;
        i += 2;
        continue;
      }
      if (ch !== '\n') out[i] = ' ';
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') {
        out[i] = ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out[i] = ' ';
      out[i + 1] = ' ';
      blockDepth = 1;
      i += 2;
      continue;
    }
    if (ch === '"') {
      out[i] = ' ';
      i += 1;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === '\\' && i + 1 < src.length) {
          if (src[i] !== '\n') out[i] = ' ';
          if (src[i + 1] !== '\n') out[i + 1] = ' ';
          i += 2;
          continue;
        }
        if (src[i] !== '\n') out[i] = ' ';
        i += 1;
      }
      if (i < src.length) {
        out[i] = ' ';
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
  start: number;
  end: number;
  raw: string;
}

function parseTopLevelSexprs(src: string, stripped: string): TopLevelSexpr[] {
  const sexprs: TopLevelSexpr[] = [];
  let i = 0;
  while (i < stripped.length) {
    if (stripped[i] !== '(') {
      i += 1;
      continue;
    }
    const start = i;
    let depth = 0;
    while (i < stripped.length) {
      if (stripped[i] === '(') depth += 1;
      else if (stripped[i] === ')') {
        depth -= 1;
        if (depth === 0) {
          const end = i + 1;
          const inner = stripped.slice(start + 1, end - 1).trim();
          const m = inner.match(/^([^\s()]+)(?:\s+([\s\S]*))?$/);
          sexprs.push({
            head: m ? m[1]! : '',
            body: m && m[2] ? m[2].trim() : '',
            start,
            end,
            raw: src.slice(start, end),
          });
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

export function checkLeanStaticVacuity(src: string, allowedAxioms: ReadonlySet<string>): VacuityViolation[] {
  const stripped = stripLeanCommentsAndStrings(src);
  const violations: VacuityViolation[] = [];

  for (const m of stripped.matchAll(/\b(sorry|admit)\b/g)) {
    const line = lineNumberAt(stripped, m.index ?? 0);
    violations.push({
      code: 'LEAN_SORRY',
      line,
      message: `Lean spec uses '${m[1]}' at line ${line}; incomplete proofs cannot pass`,
    });
  }

  const lines = stripped.split('\n');
  for (let idx = 0; idx < lines.length; idx += 1) {
    const m = lines[idx]!.match(/^\s*(?:(?:private|protected|noncomputable|unsafe|local)\s+)*axiom\s+([A-Za-z_][\w.']*)/);
    if (!m) continue;
    const name = m[1]!;
    if (!allowedAxioms.has(name)) {
      violations.push({
        code: 'LEAN_UNALLOWLISTED_AXIOM',
        line: idx + 1,
        detail: name,
        message: `Lean spec declares unallowlisted axiom '${name}' at line ${idx + 1} (pass --allow-axiom ${name} to permit)`,
      });
    }
  }

  return violations;
}

function normalizeSexprText(s: string): string {
  return s.replace(/\s+/g, ' ').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').trim();
}

export function countZ3CheckSats(src: string): number {
  const stripped = stripSmtCommentsAndStrings(src);
  const sexprs = parseTopLevelSexprs(src, stripped);
  return sexprs.filter((s) => s.head === 'check-sat' || s.head === 'check-sat-assuming').length;
}

export function checkZ3StaticVacuity(src: string): VacuityViolation[] {
  const stripped = stripSmtCommentsAndStrings(src);
  const sexprs = parseTopLevelSexprs(src, stripped);
  const violations: VacuityViolation[] = [];

  const hasCheckSat = sexprs.some((s) => s.head === 'check-sat' || s.head === 'check-sat-assuming');
  if (!hasCheckSat) {
    violations.push({
      code: 'Z3_MISSING_CHECK_SAT',
      message: 'SMT-LIB2 spec has no (check-sat) command',
    });
  }

  const asserts = sexprs.filter((s) => s.head === 'assert');
  if (asserts.length === 0) {
    violations.push({
      code: 'Z3_NO_ASSERTIONS',
      message: 'SMT-LIB2 spec has zero (assert ...) statements',
    });
  }

  for (const a of asserts) {
    const normalized = normalizeSexprText(a.body);
    if (normalized === 'false' || normalized === '(not true)') {
      const line = lineNumberAt(src, a.start);
      violations.push({
        code: 'Z3_ASSERT_FALSE',
        line,
        message: `SMT-LIB2 spec directly asserts '${normalized}' at line ${line}, making unsat vacuous`,
      });
    }
  }

  return violations;
}

/**
 * Derive an assumption-only SMT-LIB2 probe to verify base assumptions are satisfiable
 * before trusting an unsat verdict as a non-vacuous proof.
 */
export function extractZ3AssumptionOnlySpec(src: string): string | null {
  const stripped = stripSmtCommentsAndStrings(src);
  const sexprs = parseTopLevelSexprs(src, stripped);
  const firstCheckIdx = sexprs.findIndex((s) => s.head === 'check-sat' || s.head === 'check-sat-assuming');
  if (firstCheckIdx <= 0) return null;

  const prefix = sexprs.slice(0, firstCheckIdx);
  const dropHeads = new Set(['check-sat', 'check-sat-assuming', 'get-model', 'get-unsat-core', 'get-value', 'exit']);

  let lastPushIdx = -1;
  for (let i = 0; i < prefix.length; i += 1) {
    if (prefix[i]!.head === 'push') lastPushIdx = i;
  }
  if (lastPushIdx > 0) {
    const baseForms = prefix.slice(0, lastPushIdx).filter((s) => !dropHeads.has(s.head));
    if (baseForms.some((s) => s.head === 'assert')) {
      return [...baseForms.map((s) => s.raw), '(check-sat)'].join('\n') + '\n';
    }
  }

  const assertIndices: number[] = [];
  for (let i = 0; i < prefix.length; i += 1) {
    if (prefix[i]!.head === 'assert') assertIndices.push(i);
  }
  if (assertIndices.length < 2) return null;

  let propertyIdx = -1;
  for (let k = assertIndices.length - 1; k >= 0; k -= 1) {
    const idx = assertIndices[k]!;
    const form = prefix[idx]!;
    const before = src.slice(Math.max(0, form.start - 160), form.start);
    if (/;\s*@(?:property|invariant|goal)\b/i.test(before) || /:named\s+[^\s)]*(?:prop|inv|goal)/i.test(form.raw)) {
      propertyIdx = idx;
      break;
    }
  }
  if (propertyIdx < 0) {
    const lastAssert = prefix[assertIndices[assertIndices.length - 1]!]!;
    if (/^\(\s*not\b/.test(lastAssert.body)) {
      propertyIdx = assertIndices[assertIndices.length - 1]!;
    }
  }
  if (propertyIdx < 0) return null;

  const kept = prefix.filter((s, idx) => idx !== propertyIdx && !dropHeads.has(s.head));
  if (!kept.some((s) => s.head === 'assert')) return null;
  return [...kept.map((s) => s.raw), '(check-sat)'].join('\n') + '\n';
}

export function checkKaniStaticVacuity(src: string): VacuityViolation[] {
  const stripped = stripRustCommentsAndStrings(src);
  const violations: VacuityViolation[] = [];
  for (const m of stripped.matchAll(/\b(?:kani::)?assume\s*\(\s*false\s*\)/g)) {
    const line = lineNumberAt(stripped, m.index ?? 0);
    violations.push({
      code: 'KANI_ASSUME_FALSE',
      line,
      message: `Rust/Kani spec contains assume(false) at line ${line}, making verification vacuous`,
    });
  }
  return violations;
}
