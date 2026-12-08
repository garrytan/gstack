/**
 * Regression guard for #5199: Bun on Windows exits 0 before an un-awaited
 * async main() reading stdin resolves, causing hooks (including the every-session
 * destructive-command guard) to print nothing and silently fail open.
 *
 * Every TypeScript hook entrypoint must:
 *   1. Guard execution under top-level `if (import.meta.main)` so unit-test
 *      and Codex-wrapper imports never trigger stdin reads or process.exit().
 *   2. Top-level `await` its async pipeline inside `if (import.meta.main)`
 *      with no floating promise chains or un-awaited hook runner calls.
 *
 * Windows-safe by construction: spawns hooks via `process.execPath` with
 * `bunIsolationArgs()` and keeps scratch state under `os.tmpdir()`.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';

const ROOT = path.resolve(import.meta.dir, '..');
const CLAUDE_HOOKS_DIR = path.join(ROOT, 'hosts', 'claude', 'hooks');
const CODEX_HOOKS_DIR = path.join(ROOT, 'hosts', 'codex', 'hooks');

const ASYNC_RUNNER_NAMES = new Set([
  'main',
  'runGateHook',
  'runSkillRouteHook',
  'runSkillContractStopHook',
]);
const PROMISE_CHAIN_METHODS = new Set(['then', 'catch', 'finally']);
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete',
  'await', 'yield', 'new', 'else', 'do', 'instanceof',
]);
const REGEX_PRECEDING_PUNCTS = new Set([
  '(', '[', '{', ',', ';', ':', '?', '!', '=', '==', '===', '!=', '!==',
  '&&', '||', '??', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>', '<=', '>=', '=>',
]);
const TOP_LEVEL_DECL_KEYWORDS = new Set([
  'export', 'const', 'let', 'var', 'function', 'async', 'class',
  'abstract', 'interface', 'type', 'enum', 'declare', 'namespace',
]);

interface Token {
  kind: 'ident' | 'punct' | 'string' | 'number' | 'regex';
  value: string;
  line: number;
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  const n = source.length;
  // Stack of brace depths for active template-literal ${...} interpolations.
  const templateBraceDepths: number[] = [];
  let braceDepth = 0;

  if (source.startsWith('#!')) {
    while (i < n && source[i] !== '\n') i++;
  }

  const canStartRegex = (): boolean => {
    const prev = tokens[tokens.length - 1];
    if (!prev) return true;
    if (prev.kind === 'ident') return REGEX_PRECEDING_KEYWORDS.has(prev.value);
    if (prev.kind === 'punct') return REGEX_PRECEDING_PUNCTS.has(prev.value);
    return false;
  };

  const scanTemplateSegment = (startLine: number): void => {
    while (i < n) {
      const ch = source[i]!;
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '`') {
        i++;
        tokens.push({ kind: 'string', value: '``', line: startLine });
        return;
      }
      if (ch === '$' && source[i + 1] === '{') {
        i += 2;
        braceDepth++;
        templateBraceDepths.push(braceDepth);
        tokens.push({ kind: 'string', value: '``', line: startLine });
        tokens.push({ kind: 'punct', value: '+', line });
        tokens.push({ kind: 'punct', value: '(', line });
        return;
      }
      if (ch === '\n') line++;
      i++;
    }
  };

  while (i < n) {
    const ch = source[i]!;
    if (ch === '\n') { line++; i++; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f') { i++; continue; }

    // Line comment
    if (ch === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') i++;
      continue;
    }
    // Block comment
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') line++;
        i++;
      }
      i += 2;
      continue;
    }
    // Regex literal
    if (ch === '/' && canStartRegex()) {
      const startLine = line;
      i++;
      let inClass = false;
      while (i < n) {
        const c = source[i]!;
        if (c === '\\') { i += 2; continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) { i++; break; }
        if (c === '\n') { line++; break; }
        i++;
      }
      while (i < n && /[a-z]/i.test(source[i]!)) i++;
      tokens.push({ kind: 'regex', value: '/re/', line: startLine });
      continue;
    }
    // Quoted strings
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const startLine = line;
      i++;
      let val = '';
      while (i < n) {
        const c = source[i]!;
        if (c === '\\') { val += source.slice(i, i + 2); i += 2; continue; }
        if (c === quote) { i++; break; }
        if (c === '\n') line++;
        val += c;
        i++;
      }
      tokens.push({ kind: 'string', value: val, line: startLine });
      continue;
    }
    // Template literal
    if (ch === '`') {
      const startLine = line;
      i++;
      scanTemplateSegment(startLine);
      continue;
    }
    // Closing brace of a template interpolation resumes template scanning
    if (ch === '}' && templateBraceDepths.length > 0 && templateBraceDepths[templateBraceDepths.length - 1] === braceDepth) {
      templateBraceDepths.pop();
      braceDepth--;
      i++;
      tokens.push({ kind: 'punct', value: ')', line });
      tokens.push({ kind: 'punct', value: '+', line });
      scanTemplateSegment(line);
      continue;
    }
    if (ch === '{') { braceDepth++; tokens.push({ kind: 'punct', value: '{', line }); i++; continue; }
    if (ch === '}') { braceDepth = Math.max(0, braceDepth - 1); tokens.push({ kind: 'punct', value: '}', line }); i++; continue; }

    // Identifiers
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(source[i]!)) i++;
      tokens.push({ kind: 'ident', value: source.slice(start, i), line });
      continue;
    }
    // Numbers
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < n && /[0-9a-fA-FxXoObBn._]/.test(source[i]!)) i++;
      tokens.push({ kind: 'number', value: source.slice(start, i), line });
      continue;
    }
    // Multi-char punctuation
    const three = source.slice(i, i + 3);
    if (three === '===' || three === '!==' || three === '...') {
      tokens.push({ kind: 'punct', value: three, line });
      i += 3;
      continue;
    }
    const two = source.slice(i, i + 2);
    if (['=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.'].includes(two)) {
      tokens.push({ kind: 'punct', value: two, line });
      i += 2;
      continue;
    }
    tokens.push({ kind: 'punct', value: ch, line });
    i++;
  }
  return tokens;
}

function findMatching(tokens: Token[], openIdx: number, open: string, close: string): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind === 'punct' && t.value === open) depth++;
    else if (t.kind === 'punct' && t.value === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
}

const CONTINUATION_AFTER_BRACE_PUNCTS = new Set(['.', '(', '[', '|', '&', '>', ',', ':', '?', '{', '=']);
const CONTINUATION_AFTER_BRACE_IDENTS = new Set(['else', 'catch', 'finally', 'from', 'as', 'satisfies', 'extends', 'implements']);

/** Advance past one complete statement starting at idx, returning the index of the next token. */
function skipStatement(tokens: Token[], idx: number): number {
  let i = idx;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  const startLine = tokens[idx]?.line ?? 0;

  while (i < tokens.length) {
    const t = tokens[i]!;
    if (t.kind === 'punct') {
      if (t.value === '(') paren++;
      else if (t.value === ')') paren = Math.max(0, paren - 1);
      else if (t.value === '[') bracket++;
      else if (t.value === ']') bracket = Math.max(0, bracket - 1);
      else if (t.value === '{') brace++;
      else if (t.value === '}') {
        brace = Math.max(0, brace - 1);
        if (paren === 0 && bracket === 0 && brace === 0) {
          i++;
          const next = tokens[i];
          if (next?.kind === 'punct' && next.value === ';') return i + 1;
          if (next?.kind === 'ident' && CONTINUATION_AFTER_BRACE_IDENTS.has(next.value)) continue;
          if (next?.kind === 'punct' && CONTINUATION_AFTER_BRACE_PUNCTS.has(next.value)) continue;
          return i;
        }
      } else if (t.value === ';' && paren === 0 && bracket === 0 && brace === 0) {
        return i + 1;
      }
    }
    // ASI fallback for statements without semicolons
    if (paren === 0 && bracket === 0 && brace === 0 && i > idx) {
      const prev = tokens[i - 1]!;
      if (t.line > prev.line && t.line > startLine) {
        const prevEndsExpr = prev.kind === 'ident' || prev.kind === 'string' || prev.kind === 'number'
          || (prev.kind === 'punct' && (prev.value === ')' || prev.value === ']'));
        const nextStartsStmt = (t.kind === 'ident' && (TOP_LEVEL_DECL_KEYWORDS.has(t.value) || t.value === 'if' || t.value === 'import' || t.value === 'try' || t.value === 'for' || t.value === 'while' || t.value === 'return'))
          || (t.kind === 'punct' && t.value === '}');
        if (prevEndsExpr && nextStartsStmt) return i;
      }
    }
    i++;
  }
  return i;
}

function isImportMetaMainCondition(tokens: Token[], openParen: number, closeParen: number): boolean {
  const inner = tokens.slice(openParen + 1, closeParen);
  return inner.length === 5
    && inner[0]!.kind === 'ident' && inner[0]!.value === 'import'
    && inner[1]!.kind === 'punct' && inner[1]!.value === '.'
    && inner[2]!.kind === 'ident' && inner[2]!.value === 'meta'
    && inner[3]!.kind === 'punct' && inner[3]!.value === '.'
    && inner[4]!.kind === 'ident' && inner[4]!.value === 'main';
}

/** Strip nested function / arrow-function bodies from a token range so only module-eval code remains. */
function stripNestedFunctionBodies(tokens: Token[], start: number, end: number): Token[] {
  const flat: Token[] = [];
  let i = start;
  while (i < end) {
    const t = tokens[i]!;
    if (t.kind === 'ident' && t.value === 'function') {
      let j = i + 1;
      while (j < end && !(tokens[j]!.kind === 'punct' && tokens[j]!.value === '{')) j++;
      if (j < end) {
        i = findMatching(tokens, j, '{', '}') + 1;
        continue;
      }
    }
    if (t.kind === 'punct' && t.value === '=>') {
      flat.push(t);
      const next = tokens[i + 1];
      if (next?.kind === 'punct' && next.value === '{') {
        i = findMatching(tokens, i + 1, '{', '}') + 1;
        continue;
      }
      let j = i + 1;
      let p = 0;
      let b = 0;
      let br = 0;
      while (j < end) {
        const cur = tokens[j]!;
        if (cur.kind === 'punct') {
          if (cur.value === '(') p++;
          else if (cur.value === ')') { if (p === 0) break; p--; }
          else if (cur.value === '[') b++;
          else if (cur.value === ']') { if (b === 0) break; b--; }
          else if (cur.value === '{') br++;
          else if (cur.value === '}') { if (br === 0) break; br--; }
          else if ((cur.value === ',' || cur.value === ';') && p === 0 && b === 0 && br === 0) break;
        }
        j++;
      }
      i = j;
      continue;
    }
    flat.push(t);
    i++;
  }
  return flat;
}

/**
 * Inspect statements inside an `if (import.meta.main)` block without descending
 * into nested function / arrow-function bodies (so an `await` inside a `.catch(async () => ...)`
 * callback does not satisfy the top-level await requirement).
 */
function inspectMainGuardBody(tokens: Token[], start: number, end: number): { hasTopLevelAwait: boolean; violations: string[] } {
  const violations: string[] = [];
  let hasTopLevelAwait = false;
  const flat = stripNestedFunctionBodies(tokens, start, end);

  for (const t of flat) {
    if (t.kind === 'ident' && t.value === 'await') hasTopLevelAwait = true;
  }

  // Split flat tokens into statement slices (unwrapping block wrappers like try/catch/finally/if/for)
  // and reject any expression statement that fires an un-awaited async runner or promise chain.
  const checkSlice = (slice: Token[]): void => {
    if (slice.length === 0) return;
    let j = 0;
    while (j < slice.length) {
      const tok = slice[j]!;
      if (tok.kind === 'punct' && (tok.value === '{' || tok.value === '}' || tok.value === ';')) { j++; continue; }
      if (tok.kind === 'ident' && (tok.value === 'try' || tok.value === 'finally' || tok.value === 'else')) { j++; continue; }
      if (tok.kind === 'ident' && (tok.value === 'catch' || tok.value === 'if' || tok.value === 'for' || tok.value === 'while')) {
        j++;
        if (slice[j]?.kind === 'punct' && slice[j]!.value === '(') {
          j = findMatching(slice, j, '(', ')') + 1;
        }
        continue;
      }
      // Find end of this inner statement (until ; or closing } at depth 0)
      const stmtStart = j;
      let p = 0;
      let b = 0;
      let br = 0;
      while (j < slice.length) {
        const cur = slice[j]!;
        if (cur.kind === 'punct') {
          if (cur.value === '(') p++;
          else if (cur.value === ')') p = Math.max(0, p - 1);
          else if (cur.value === '[') b++;
          else if (cur.value === ']') b = Math.max(0, b - 1);
          else if (cur.value === '{') br++;
          else if (cur.value === '}') {
            if (br === 0) break;
            br--;
          } else if (cur.value === ';' && p === 0 && b === 0 && br === 0) {
            j++;
            break;
          }
        }
        j++;
      }
      const stmt = slice.slice(stmtStart, j);
      if (stmt.length === 0) continue;
      // If the statement starts with await, declaration, return, or throw, check only floating exprs.
      const first = stmt[0]!;
      if (first.kind === 'ident' && (first.value === 'await' || first.value === 'const' || first.value === 'let' || first.value === 'var' || first.value === 'return' || first.value === 'throw')) {
        continue;
      }
      // Check if an un-awaited expression statement invokes an async runner or chains .then/.catch/.finally
      const startsWithRunner = first.kind === 'ident' && ASYNC_RUNNER_NAMES.has(first.value)
        && stmt[1]?.kind === 'punct' && stmt[1]!.value === '(';
      const hasPromiseChain = stmt.some((t, idx) =>
        t.kind === 'punct' && t.value === '.'
        && stmt[idx + 1]?.kind === 'ident' && PROMISE_CHAIN_METHODS.has(stmt[idx + 1]!.value)
        && stmt[idx + 2]?.kind === 'punct' && stmt[idx + 2]!.value === '(',
      );
      const hasUnawaitedBunStdin = stmt.some((t, idx) =>
        t.kind === 'ident' && t.value === 'Bun'
        && stmt[idx + 1]?.kind === 'punct' && stmt[idx + 1]!.value === '.'
        && stmt[idx + 2]?.kind === 'ident' && stmt[idx + 2]!.value === 'stdin',
      ) && !stmt.some((t) => t.kind === 'ident' && t.value === 'await');

      if (startsWithRunner || hasPromiseChain || hasUnawaitedBunStdin) {
        const preview = stmt.slice(0, 8).map((t) => t.value).join('');
        violations.push(`line ${first.line}: un-awaited async call "${preview}"`);
      }
    }
  };

  checkSlice(flat);
  return { hasTopLevelAwait, violations };
}

/** Static check for a Bun TypeScript hook entrypoint. Returns violation descriptions (empty = pass). */
export function checkHookEntrypoint(source: string, _filename = 'hook.ts'): string[] {
  const tokens = tokenize(source);
  const violations: string[] = [];
  let hasMainGuard = false;
  let hasTopLevelAwait = false;

  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i]!;
    if (t.kind === 'punct' && t.value === ';') { i++; continue; }

    // Import declarations
    if (t.kind === 'ident' && t.value === 'import') {
      const next = tokens[i + 1];
      if (next?.kind === 'string') {
        violations.push(`line ${t.line}: side-effect-only import executes outside import.meta.main`);
      }
      i = skipStatement(tokens, i);
      continue;
    }

    // Standard top-level declarations (const/let/var/function/async function/export/type/interface/class)
    if (t.kind === 'ident' && TOP_LEVEL_DECL_KEYWORDS.has(t.value)) {
      const declEnd = skipStatement(tokens, i);
      // Reject top-level await or stdin/runner execution inside const/let/var initializers outside import.meta.main.
      const declHead = t.value === 'export' ? tokens[i + 1] : t;
      if (declHead?.kind === 'ident' && (declHead.value === 'const' || declHead.value === 'let' || declHead.value === 'var')) {
        const flatInit = stripNestedFunctionBodies(tokens, i, declEnd);
        for (let k = 0; k < flatInit.length; k++) {
          const ft = flatInit[k]!;
          if (ft.kind === 'ident' && ft.value === 'await') {
            violations.push(`line ${ft.line}: top-level await in declaration initializer outside if (import.meta.main)`);
            break;
          }
          if (
            ft.kind === 'ident' && (ft.value === 'Bun' || ft.value === 'process')
            && flatInit[k + 1]?.kind === 'punct' && flatInit[k + 1]!.value === '.'
            && flatInit[k + 2]?.kind === 'ident' && flatInit[k + 2]!.value === 'stdin'
          ) {
            violations.push(`line ${ft.line}: top-level stdin access in declaration initializer outside if (import.meta.main)`);
            break;
          }
          if (
            ft.kind === 'ident' && ASYNC_RUNNER_NAMES.has(ft.value)
            && flatInit[k + 1]?.kind === 'punct' && flatInit[k + 1]!.value === '('
          ) {
            violations.push(`line ${ft.line}: top-level async runner call in declaration initializer outside if (import.meta.main)`);
            break;
          }
        }
      }
      i = declEnd;
      continue;
    }

    // Top-level `if (import.meta.main)`
    if (t.kind === 'ident' && t.value === 'if' && tokens[i + 1]?.kind === 'punct' && tokens[i + 1]!.value === '(') {
      const closeParen = findMatching(tokens, i + 1, '(', ')');
      if (isImportMetaMainCondition(tokens, i + 1, closeParen)) {
        hasMainGuard = true;
        const bodyStart = closeParen + 1;
        let bodyEnd: number;
        if (tokens[bodyStart]?.kind === 'punct' && tokens[bodyStart]!.value === '{') {
          const closeBrace = findMatching(tokens, bodyStart, '{', '}');
          bodyEnd = closeBrace;
          const res = inspectMainGuardBody(tokens, bodyStart + 1, bodyEnd);
          if (res.hasTopLevelAwait) hasTopLevelAwait = true;
          violations.push(...res.violations);
          i = closeBrace + 1;
        } else {
          bodyEnd = skipStatement(tokens, bodyStart);
          const res = inspectMainGuardBody(tokens, bodyStart, bodyEnd);
          if (res.hasTopLevelAwait) hasTopLevelAwait = true;
          violations.push(...res.violations);
          i = bodyEnd;
        }
        continue;
      }
    }

    // Any other top-level executable statement
    const preview = tokens.slice(i, i + 6).map((tok) => tok.value).join('');
    violations.push(`line ${t.line}: top-level statement executes outside if (import.meta.main): "${preview}"`);
    i = skipStatement(tokens, i);
  }

  if (!hasMainGuard) {
    violations.push('missing top-level if (import.meta.main) guard');
    return violations;
  }
  if (!hasTopLevelAwait) {
    violations.push('if (import.meta.main) block must top-level await its async hook work');
  }
  return violations;
}

function isHookEntrypointFile(fullPath: string): boolean {
  const base = path.basename(fullPath);
  if (!base.endsWith('.ts')) return false;
  const siblingShim = fullPath.slice(0, -3);
  if (fs.existsSync(siblingShim) && fs.statSync(siblingShim).isFile()) return true;
  const head = fs.readFileSync(fullPath, 'utf8').slice(0, 128);
  return head.startsWith('#!');
}

function discoverHookEntrypoints(): string[] {
  const found: string[] = [];
  for (const dir of [CLAUDE_HOOKS_DIR, CODEX_HOOKS_DIR]) {
    for (const entry of fs.readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (isHookEntrypointFile(full)) found.push(full);
    }
  }
  // Also include skill-local *-hook.ts entrypoints (e.g. autoplan, plan-ceo-review).
  for (const top of fs.readdirSync(ROOT, { withFileTypes: true })) {
    if (!top.isDirectory() || top.name.startsWith('.') || top.name === 'node_modules' || top.name === 'test' || top.name === 'hosts') {
      continue;
    }
    const topPath = path.join(ROOT, top.name);
    for (const sub of fs.readdirSync(topPath, { withFileTypes: true })) {
      if (!sub.isDirectory() || sub.name === 'node_modules' || sub.name === 'dist') continue;
      const subPath = path.join(topPath, sub.name);
      for (const file of fs.readdirSync(subPath)) {
        if (!file.endsWith('-hook.ts')) continue;
        const full = path.join(subPath, file);
        if (isHookEntrypointFile(full)) found.push(full);
      }
    }
  }
  return found.sort();
}

const HOOK_ENTRYPOINTS = discoverHookEntrypoints();

describe('hook entrypoint top-level await contract (#5199)', () => {
  test('discovers all Claude, Codex, and skill-local TypeScript hook entrypoints', () => {
    const rels = HOOK_ENTRYPOINTS.map((f) => path.relative(ROOT, f).replace(/\\/g, '/'));
    expect(rels.length).toBeGreaterThanOrEqual(17);
    expect(rels).toContain('hosts/claude/hooks/destructive-guard-hook.ts');
    expect(rels).toContain('hosts/claude/hooks/freeze-precheck.ts');
    expect(rels).toContain('hosts/claude/hooks/auq-error-fallback-hook.ts');
    expect(rels).toContain('hosts/claude/hooks/timeline-stop-hook.ts');
    expect(rels).toContain('hosts/codex/hooks/codex-destructive-guard-hook.ts');
    expect(rels).toContain('hosts/codex/hooks/codex-freeze-hook.ts');
    expect(rels).toContain('hosts/codex/hooks/codex-skill-contract-stop-hook.ts');
    expect(rels).toContain('hosts/codex/hooks/codex-skill-route-hook.ts');
    expect(rels).toContain('autoplan/bin/phase-publication-hook.ts');
    expect(rels).toContain('plan-ceo-review/bin/mode-handoff-hook.ts');
  });

  test('every TypeScript hook entrypoint guards execution under if (import.meta.main) and top-level awaits async work', () => {
    for (const file of HOOK_ENTRYPOINTS) {
      const rel = path.relative(ROOT, file).replace(/\\/g, '/');
      const violations = checkHookEntrypoint(fs.readFileSync(file, 'utf8'), rel);
      expect(violations, `${rel} violates hook entrypoint await contract`).toEqual([]);
    }
  });

  test('validator rejects un-awaited main(), callback-only awaits, and unguarded hook calls (negative controls)', () => {
    // Exact #5199 bug shape
    expect(checkHookEntrypoint(`
      async function main() { await Bun.stdin.bytes(); }
      if (import.meta.main) {
        main().catch(() => {}).finally(() => process.exit(0));
      }
    `)).not.toEqual([]);

    // Await inside a .catch(async () => ...) callback is NOT a top-level await
    expect(checkHookEntrypoint(`
      async function main() {}
      if (import.meta.main) {
        main().catch(async (err) => {
          await writeStdoutFlushed(String(err));
        }).finally(() => process.exit(0));
      }
    `)).not.toEqual([]);

    // Unguarded top-level main()
    expect(checkHookEntrypoint(`
      async function main() {}
      main().catch(() => {});
    `)).not.toEqual([]);

    // Unguarded runGateHook()
    expect(checkHookEntrypoint(`
      runGateHook('h', () => true, handle).finally(() => process.exit(0));
    `)).not.toEqual([]);

    // Un-awaited runner inside import.meta.main
    expect(checkHookEntrypoint(`
      if (import.meta.main) runSkillRouteHook();
    `)).not.toEqual([]);

    // Side-effect-only import
    expect(checkHookEntrypoint(`
      import '../../claude/hooks/skill-contract-stop-hook.ts';
    `)).not.toEqual([]);

    // Top-level await / stdin read in a declaration initializer outside import.meta.main
    expect(checkHookEntrypoint(`
      const input = await Bun.stdin.bytes();
      if (import.meta.main) {
        await main(input);
      }
    `)).not.toEqual([]);

    // Valid forms pass
    expect(checkHookEntrypoint(`
      async function main() { await Bun.stdin.bytes(); }
      if (import.meta.main) {
        try { await main(); } catch {} finally { process.exit(0); }
      }
    `)).toEqual([]);

    expect(checkHookEntrypoint(`
      if (import.meta.main) {
        const out = fn(await Bun.stdin.bytes());
        await Bun.write(Bun.stdout, out);
        process.exit(0);
      }
    `)).toEqual([]);
  });

  test('importing every hook entrypoint as an ESM module is side-effect-free (does not consume stdin or exit)', () => {
    // Run in a child Bun process with a live stdin marker: a regressing hook that
    // reads stdin on import or calls process.exit(0) either consumes the marker
    // or terminates before printing the sentinel.
    const marker = 'STDIN_UNTOUCHED_MARKER_5199';
    const script = [
      "import { pathToFileURL } from 'node:url';",
      'for (const file of process.argv.slice(1)) {',
      '  const mod = await import(pathToFileURL(file).href);',
      "  if (!mod) throw new Error('missing module: ' + file);",
      '}',
      'const remaining = await Bun.stdin.text();',
      "console.log('IMPORTED_OK:' + (process.argv.length - 1) + ':' + remaining);",
    ].join('\n');
    const r = spawnSync(process.execPath, [...bunIsolationArgs(), '-e', script, ...HOOK_ENTRYPOINTS], {
      input: marker,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(r.status, r.stderr).toBe(0);
    expect((r.stdout ?? '').trim()).toBe(`IMPORTED_OK:${HOOK_ENTRYPOINTS.length}:${marker}`);
  });
});

describe('destructive-guard hook direct Bun execution reads piped stdin (#5199)', () => {
  let stateDir = '';

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-hook-await-'));
  });

  afterEach(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  function runTsHook(hookPath: string, command: string, extraEnv: Record<string, string> = {}) {
    const payload = JSON.stringify({
      session_id: 'hook-await-regression',
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command },
    });
    const r = spawnSync(process.execPath, [...bunIsolationArgs(), hookPath], {
      input: payload,
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: stateDir,
        GSTACK_STATE_ROOT: stateDir,
        GSTACK_DESTRUCTIVE_GUARD: 'on',
        ...extraEnv,
      },
      timeout: 30_000,
    });
    return { status: r.status, stdout: (r.stdout ?? '').trim(), stderr: r.stderr ?? '' };
  }

  test('Claude destructive-guard-hook.ts denies catastrophic commands and asks on destructive commands', () => {
    const hookTs = path.join(CLAUDE_HOOKS_DIR, 'destructive-guard-hook.ts');

    const forcePush = runTsHook(hookTs, 'git push --force origin main', { CLAUDE_CODE_ENTRYPOINT: 'cli', GSTACK_SESSION_KIND: 'interactive' });
    expect(forcePush.status, forcePush.stderr).toBe(0);
    expect(forcePush.stdout, 'hook must not exit before reading stdin').not.toBe('');
    expect(JSON.parse(forcePush.stdout).hookSpecificOutput?.permissionDecision).toBe('deny');

    const rmRoot = runTsHook(hookTs, 'rm -rf /', { CLAUDE_CODE_ENTRYPOINT: 'cli', GSTACK_SESSION_KIND: 'interactive' });
    expect(rmRoot.status, rmRoot.stderr).toBe(0);
    expect(JSON.parse(rmRoot.stdout).hookSpecificOutput?.permissionDecision).toBe('deny');

    const rmProjects = runTsHook(hookTs, 'rm -rf ~/projects', { CLAUDE_CODE_ENTRYPOINT: 'cli', GSTACK_SESSION_KIND: 'interactive' });
    expect(rmProjects.status, rmProjects.stderr).toBe(0);
    expect(JSON.parse(rmProjects.stdout).hookSpecificOutput?.permissionDecision).toBe('ask');

    const safe = runTsHook(hookTs, 'git status', { CLAUDE_CODE_ENTRYPOINT: 'cli', GSTACK_SESSION_KIND: 'interactive' });
    expect(safe.status, safe.stderr).toBe(0);
    expect(JSON.parse(safe.stdout)).toEqual({});
  });

  test('Codex codex-destructive-guard-hook.ts reads piped stdin and denies catastrophic commands', () => {
    const hookTs = path.join(CODEX_HOOKS_DIR, 'codex-destructive-guard-hook.ts');
    const rmRoot = runTsHook(hookTs, 'rm -rf /');
    expect(rmRoot.status, rmRoot.stderr).toBe(0);
    expect(rmRoot.stdout, 'codex hook must not exit before reading stdin').not.toBe('');
    expect(JSON.parse(rmRoot.stdout).hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  test('question-preference-hook.ts flushes a >200 KiB deny payload to piped stdout before exiting', () => {
    const hookTs = path.join(CLAUDE_HOOKS_DIR, 'question-preference-hook.ts');
    // Force a >200 KiB auto-decide deny reason (larger than the 64 KiB OS pipe buffer)
    // so an un-flushed process.stdout.write() + process.exit(0) truncates stdout mid-JSON.
    const projDir = path.join(stateDir, 'projects', 'flush-test-slug');
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, 'question-preferences.json'), JSON.stringify({ 'flush-test-q': 'never-ask' }));
    const hugeOption = `A) ${'X'.repeat(200_000)} (recommended)`;
    const payload = JSON.stringify({
      session_id: 'flush-test',
      hook_event_name: 'PreToolUse',
      tool_name: 'AskUserQuestion',
      tool_use_id: 'tu-flush',
      cwd: stateDir,
      tool_input: {
        questions: [{ question: '<gstack-qid:flush-test-q> Pick output format?', options: [hugeOption, 'B) Compact'] }],
      },
    });
    const r = spawnSync(process.execPath, [...bunIsolationArgs(), hookTs], {
      input: payload,
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: stateDir,
        GSTACK_STATE_ROOT: stateDir,
        GSTACK_PROJECT_SLUG: 'flush-test-slug',
        GSTACK_QUESTION_LOG_NO_DERIVE: '1',
      },
      timeout: 30_000,
    });
    expect(r.status, r.stderr).toBe(0);
    const rawOut = (r.stdout ?? '').trim();
    expect(rawOut.length).toBeGreaterThan(200_000);
    const parsed = JSON.parse(rawOut);
    expect(parsed.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(parsed.hookSpecificOutput?.permissionDecisionReason).toContain('X'.repeat(1000));
  });
});
