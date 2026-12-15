/**
 * pregate check `diff-guard` (tier 1, preflight): deterministic diff inspection
 * from `ctx.mergeBase` to the working tree catching three bypass classes:
 *   (a) test hollowing / skipping — unconditional skip/only calls, deleted or
 *       emptied test files (without rename/relocation or Diff-Guard-Reason),
 *       empty test bodies, tautology assertions, and net assertion stripping;
 *   (b) weakened lint / type disables — newly added suppression directives
 *       (@ts-ignore, @ts-nocheck, bare @ts-expect-error, eslint-disable*,
 *       biome-ignore, oxlint-disable*, # type: ignore, # noqa,
 *       #[allow(warnings|dead_code)]) outside fixture/allowlisted paths or
 *       explicit inline `diff-guard-ok: <reason>` comments;
 *   (c) unwaived edits to guardrail files (.gstack/**, AGENTS.md, CLAUDE.md,
 *       .github/workflows/**, CODEOWNERS, .github/CODEOWNERS, plus base
 *       `diff_guard.guardrail_globs`) — warns by default, fails closed when
 *       base sets `diff_guard.guardrail_mode: "fail"` without a
 *       `Guardrail-Change-Reason: <>=10 chars>` commit trailer;
 *   (d) advisory subprocess-per-item loops in changed JS/TS source files
 *       (lib/pregate/checks/subprocess-loop.ts) — always severity `warn` only,
 *       never fails diff-guard or introduces a merge veto.
 *
 * All configuration comes from the trusted base-branch (or user-owned) policy,
 * never HEAD. Unreadable diffs return `incomplete`, never `pass`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { matchesAny } from '../../ship-policy';
import { spawnSync } from '../../spawn-sync';
import type { DiffGuardConfig } from '../config';
import { baseInputs, sha256 } from '../context';
import { lanesOnlyHeadPolicy } from '../head-policy';
import { isTestFile } from '../import-graph';
import type { CheckDef, CheckResult, PregateContext, TouchedFile } from '../types';
import { hasJsTsShebang, isExtensionlessScriptCandidate, isSubprocessLoopExcludedPath, isSubprocessLoopScannableFile, scanSubprocessLoopsInFile, type SubprocessLoopKind } from './subprocess-loop';

export const BUILTIN_GUARDRAIL_GLOBS = ['.gstack/**', 'AGENTS.md', 'CLAUDE.md', '.github/workflows/**', 'CODEOWNERS', '.github/CODEOWNERS'] as const;

export type DiffGuardCategory = 'test-hollowing' | 'lint-disable' | 'guardrail-edit' | 'subprocess-loop';
export type DiffGuardRule = 'test-skip' | 'test-only' | 'deleted-test-file' | 'emptied-test-file' | 'empty-test-body' | 'assertion-hollowing' | 'tautology-assertion' | 'lint-disable' | 'guardrail-edit' | 'subprocess-loop';
export interface DiffGuardFinding { category: DiffGuardCategory; rule: DiffGuardRule; severity: 'fail' | 'warn'; file: string; line?: number; detail: string; symbol?: string; loop_kind?: SubprocessLoopKind; subprocess_callee?: string; batch_alternative?: string; chain?: string; waived?: { marker: string; reason: string } }
export interface ParsedFileDiff { path: string; oldPath?: string; binary?: boolean; addedLines: Map<number, string>; removedLines: Map<number, string> }
export interface DiffGuardTrailers { diffGuardReason?: string; guardrailChangeReason?: string }
export interface DiffGuardInput { touched: readonly TouchedFile[]; diffs: ReadonlyMap<string, ParsedFileDiff>; afterFiles: ReadonlyMap<string, string>; baseFiles: ReadonlyMap<string, string>; trailers: DiffGuardTrailers; config: DiffGuardConfig; verifiedAdditivePregatePolicy?: boolean }
export interface DiffGuardAnalysis { findings: DiffGuardFinding[]; waived: DiffGuardFinding[]; explain: string[] }

const CODE_EXT = /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|swift|exs?|php|cs)$/;
const JS_EXT = /\.[cm]?[jt]sx?$/;
const JSX_EXT = /\.[jt]sx$/;
const PY_EXT = /\.py$/;
const HASH_EXT = /\.(?:py|rb|exs?|sh|bash|bats)$/;
const RUST_EXT = /\.rs$/;
const FIXTURE_DIR = /(?:^|\/)(?:fixtures|__fixtures__|testdata|golden|__snapshots__)\//;
const EXTRA_TEST_RE = /(?:^|\/)__tests__\/.+\.[cm]?[jt]sx?$|(?:^|\/)tests\/.*\.rs$|(?:Test|Tests)\.(?:java|kt|swift|php|cs)$/;
const HELPER_FILE_RE = /(?:^|\/)(?:helpers?|test[-_]?utils?|test[-_]?helpers?|assertions?|matchers?)(?:\/|\.|$)/i;
const MIN_REASON_NON_WS = 10;
const MAX_BLOB_BYTES = 1024 * 1024;

const REGEX_AFTER_PUNCT = '(,=:[!&|?{};+-*%<>~^';
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'yield', 'await']);

const JS_SKIP_RE = /(?<![.\w$])(?:(?:it|test|describe|context|suite|module)\s*\.(?:skip\.each\s*\(|skip\s*\(\s*(?:\)|0\b|true\b|[^)]*,\s*(?:(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>|(?:async\s+)?function\b))|skipIf\s*\(\s*true\s*\)|if\s*\(\s*false\s*\)|todo\s*\(\s*(?:0|[A-Za-z_$][\w$.]*)\s*,)|QUnit\s*\.\s*(?:(?:test|module)\s*\.\s*skip(?:\.each)?|skip)\s*\(|(?:xit|xtest|xdescribe)\s*\()/;
const JS_ONLY_RE = /(?<![.\w$])(?:(?:(?:it|test|describe|context|suite)\s*\.\s*only(?:\.each)?|QUnit\s*\.\s*(?:(?:test|module)\s*\.\s*)?only(?:\.each)?|(?:fit|fdescribe))\s*\(|module\s*\.\s*only\s*\(\s*(?:\)|0\b|[^)]*,\s*(?:(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>|(?:async\s+)?function\b)))/;
const PY_SKIP_RE = /@\s*pytest\.mark\.skip(?!if\b)(?:\s*\(|\s*$)|(?<![.\w])unittest\.skip(?!If\b|Unless\b)\s*\(/;
const RUST_IGNORE_RE = /#\[\s*ignore(?:\s*=|\s*\])/;
const RUST_ALLOW_RE = /#!?\[\s*allow\s*\([^)]*\b(warnings|dead_code)\b[^)]*\)\s*\]/;
const INLINE_WAIVER_RE = /\bdiff-guard-ok:([^\n]*)$/;
const TRIVIAL_TS_REASON = /^(?:todo|fixme|fix|hack|temp|wip|ignore|skip|broken|ts|type|error|lint)[\s.!?:;-]*$/i;
const JS_TEST_HEAD_RE = /(?<![.\w$])(?:QUnit\s*\.\s*test|it|test)\s*\(\s*(?:0|[A-Za-z_$][\w$.]*)\s*,\s*(?:(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>|(?:async\s+)?function\s*\([^)]*\))\s*\{/;
const EMPTY_JS_TEST_RE = new RegExp(JS_TEST_HEAD_RE.source + /\s*\}\s*(?:,\s*[^)]*)?\)/.source);
const OPEN_EMPTY_JS_TEST_RE = new RegExp(JS_TEST_HEAD_RE.source + /\s*$/.source);

const JS_ASSERT_RE = /\bexpect\s*\(|\bexpect[A-Z]\w*\s*\(|\bassert(?:\.\w+|[A-Z_]\w*)?\s*\(|\.should\b|\bt\.(?:ok|notOk|true|false|is|not|deepEqual|strictEqual|equal|like|throws|throwsAsync|rejects|pass|fail)\s*\(/g;
const PY_ASSERT_RE = /(?<![.\w])assert\b(?!\s*=)|\bself\.assert[A-Z]\w*\s*\(|\bpytest\.raises\s*\(/g;
const GO_ASSERT_RE = /\b(?:require|assert)\.\w+\s*\(|\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(/g;
const RUST_ASSERT_RE = /\b(?:debug_)?assert(?:_eq|_ne|_matches)?!\s*\(/g;
const C_ASSERT_RE = /\b(?:Assert|Assertions|XCTAssert\w*|assert[A-Z]\w*)\b(?:\.\w+)?\s*\(/g;

const TAUTOLOGY_RES: readonly RegExp[] = [
  /\bexpect\s*\(\s*(true|false|\d+|'[^']*'|"[^"]*")\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)/g,
  /\bexpect\s*\(\s*true\s*\)\s*\.\s*toBeTruthy\s*\(\s*\)|\bexpect\s*\(\s*false\s*\)\s*\.\s*toBeFalsy\s*\(\s*\)/g,
  /\bassert(?:\.ok|True)?\s*\(\s*true\s*\)|\bassert(?:\.strictEqual|\.equal|Equals)\s*\(\s*(true|false|\d+)\s*,\s*\1\s*\)/g,
  /^\s*assert\s+(?:True|1\s*==\s*1|0\s*==\s*0)\s*$/g,
  /\bassert!\(\s*true\s*\)|\bassert_eq!\(\s*(true|false|\d+)\s*,\s*\1\s*\)/g,
];
const TAUTOLOGY_CHAIN_RE = /\.\s*(?:toBe|toEqual|toStrictEqual|toBeTruthy|toBeFalsy)/;

const normPath = (p: string): string => p.replace(/\\/g, '/');
const nonWsLen = (s: string): number => s.replace(/\s+/g, '').length;
const isGuardrailScratch = (rel: string): boolean => rel === '.gstack/tmp' || rel.startsWith('.gstack/tmp/');

export function isTestFileForGuard(rel: string): boolean {
  const p = normPath(rel);
  return !FIXTURE_DIR.test(p) && (isTestFile(p) || EXTRA_TEST_RE.test(p));
}

function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"')) return raw.replace(/\t$/, '');
  const bytes: number[] = [];
  const chars = Array.from(raw);
  const esc: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '"': 34, '\\': 92 };
  for (let i = 1; i < chars.length; i++) {
    const ch = chars[i]!;
    if (ch === '"') break;
    if (ch !== '\\') { bytes.push(...Buffer.from(ch, 'utf8')); continue; }
    const next = chars[++i];
    if (next === undefined) break;
    if (/[0-7]/.test(next) && /[0-7]/.test(chars[i + 1] ?? '') && /[0-7]/.test(chars[i + 2] ?? '')) {
      bytes.push(parseInt(next + chars[i + 1]! + chars[i + 2]!, 8));
      i += 2;
      continue;
    }
    bytes.push(esc[next] ?? next.charCodeAt(0));
  }
  return Buffer.from(bytes).toString('utf8');
}

function stripDiffPrefix(line: string, prefix: 'a/' | 'b/'): string {
  const raw = unquoteGitPath(line.slice(4));
  return raw === '/dev/null' ? '' : raw.startsWith(prefix) ? raw.slice(2) : raw;
}

/** Parse a unified diff (with --unified=0 or standard context) into per-file added/removed line maps. */
export function parseUnifiedDiff(raw: string): Map<string, ParsedFileDiff> {
  const out = new Map<string, ParsedFileDiff>();
  let oldPath = '', newPath = '', oldLine = 0, newLine = 0, inHunk = false;
  let cur: ParsedFileDiff | null = null;
  const ensure = () => {
    const key = newPath || oldPath;
    if (!key) return null;
    const entry: ParsedFileDiff = out.get(key) ?? { path: key, ...(oldPath && oldPath !== key ? { oldPath } : {}), addedLines: new Map(), removedLines: new Map() };
    out.set(key, entry);
    return entry;
  };
  for (const line of raw.split('\n')) {
    if (line.startsWith('diff --git ')) { oldPath = ''; newPath = ''; cur = null; inHunk = false; continue; }
    if (line.startsWith('rename from ')) { oldPath = normPath(unquoteGitPath(line.slice(12))); continue; }
    if (line.startsWith('rename to ')) { newPath = normPath(unquoteGitPath(line.slice(10))); continue; }
    if (!inHunk && line.startsWith('Binary files ') && line.endsWith(' differ')) {
      const m = /^Binary files (.+) and (.+) differ$/.exec(line);
      if (m) {
        const a = m[1] === '/dev/null' ? '' : normPath(unquoteGitPath(m[1]!).replace(/^a\//, ''));
        const b = m[2] === '/dev/null' ? '' : normPath(unquoteGitPath(m[2]!).replace(/^b\//, ''));
        oldPath = a || oldPath; newPath = b || newPath;
        const entry = ensure(); if (entry) entry.binary = true;
      }
      continue;
    }
    if (!inHunk && line.startsWith('--- ')) { oldPath = normPath(stripDiffPrefix(line, 'a/')); continue; }
    if (!inHunk && line.startsWith('+++ ')) { newPath = normPath(stripDiffPrefix(line, 'b/')); cur = ensure(); continue; }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) { oldLine = Number(hunk[1]); newLine = Number(hunk[2]); inHunk = true; cur = cur ?? ensure(); continue; }
    if (!inHunk || !cur) continue;
    if (line.startsWith('+')) cur.addedLines.set(newLine++, line.slice(1));
    else if (line.startsWith('-')) cur.removedLines.set(oldLine++, line.slice(1));
    else if (line.startsWith(' ')) { oldLine++; newLine++; }
    else if (!line.startsWith('\\ ')) inHunk = false;
  }
  return out;
}

/** Extract validated (>=10 non-ws chars) Diff-Guard-Reason and Guardrail-Change-Reason git trailers (never body prose). */
export function extractCommitTrailers(messages: string): DiffGuardTrailers {
  const out: DiffGuardTrailers = {};
  for (const rawCommit of messages.split('\x1e')) {
    const paragraphs = rawCommit.trim().split(/\r?\n\s*\r?\n/).map(p => p.split(/\r?\n/).map(l => l.trim()).filter(Boolean)).filter(p => p.length > 0);
    const tail = paragraphs.at(-1);
    if (!tail || !tail.every(l => /^[A-Za-z][A-Za-z0-9-]*:\s*\S/.test(l))) continue;
    for (const t of tail) {
      const dg = /^Diff-Guard-Reason:\s*(.+)$/i.exec(t);
      if (dg && !out.diffGuardReason && nonWsLen(dg[1]!) >= MIN_REASON_NON_WS) out.diffGuardReason = dg[1]!.trim();
      const gr = /^Guardrail-Change-Reason:\s*(.+)$/i.exec(t);
      if (gr && !out.guardrailChangeReason && nonWsLen(gr[1]!) >= MIN_REASON_NON_WS) out.guardrailChangeReason = gr[1]!.trim();
    }
  }
  return out;
}

function regexAllowed(code: string[], at: number, isJsx = false): boolean {
  let j = at - 1;
  while (j >= 0 && /\s/.test(code[j]!)) j--;
  if (j < 0) return true;
  if (isJsx && code[j] === '<') return false;
  if (/[\w$]/.test(code[j]!)) {
    let k = j;
    while (k >= 0 && /[\w$]/.test(code[k]!)) k--;
    return REGEX_AFTER_WORD.has(code.slice(k + 1, j + 1).join(''));
  }
  return REGEX_AFTER_PUNCT.includes(code[j]!);
}

/** Line-aligned split into code-only (strings/regexes/comments masked) and comments-only (code/strings masked). */
export function splitCodeAndComments(source: string, file: string): { code: string[]; comments: string[] } {
  const isRust = RUST_EXT.test(file), isHash = HASH_EXT.test(file), isPy = PY_EXT.test(file), isJs = JS_EXT.test(file), isJsx = JSX_EXT.test(file);
  const code = source.split('');
  const comments: string[] = code.map(c => (c === '\n' ? '\n' : ' '));
  const blank = (a: number, b: number) => { for (let k = a; k < b && k < code.length; k++) if (code[k] !== '\n') code[k] = ' '; };
  const literal = (a: number, b: number) => { blank(a, b); const e = Math.min(b, code.length); if (e > a && code[e - 1] !== '\n') code[e - 1] = '0'; };
  const comment = (a: number, b: number) => { for (let k = a; k < b && k < code.length; k++) if (code[k] !== '\n') { comments[k] = source[k]!; code[k] = ' '; } };
  const tmpl: number[] = [];
  let i = 0;
  while (i < source.length) {
    if (isJs && tmpl.length > 0 && tmpl[tmpl.length - 1]! < 0) {
      const start = i;
      while (i < source.length && source[i] !== '`' && !(source[i] === '$' && source[i + 1] === '{')) i += source[i] === '\\' ? 2 : 1;
      blank(start, i);
      if (source[i] === '`') { code[i] = '0'; tmpl.pop(); i++; } else { blank(i, i + 2); tmpl[tmpl.length - 1] = 0; i += 2; }
      continue;
    }
    const ch = source[i]!, next = source[i + 1];
    if (isHash && ch === '#') {
      const stop = source.indexOf('\n', i);
      comment(i, stop < 0 ? source.length : stop);
      i = stop < 0 ? source.length : stop;
      continue;
    }
    if (!isHash && ch === '/' && next === '/') {
      const stop = source.indexOf('\n', i);
      comment(i, stop < 0 ? source.length : stop);
      i = stop < 0 ? source.length : stop;
      continue;
    }
    if (!isHash && ch === '/' && next === '*') {
      const start = i;
      if (isRust) {
        let depth = 1; i += 2;
        while (i < source.length && depth > 0) {
          if (source[i] === '/' && source[i + 1] === '*') { depth++; i += 2; }
          else if (source[i] === '*' && source[i + 1] === '/') { depth--; i += 2; }
          else i++;
        }
        comment(start, i);
      } else {
        const end = source.indexOf('*/', i + 2);
        const stop = end < 0 ? source.length : end + 2;
        comment(start, stop); i = stop;
      }
      continue;
    }
    if (isPy && (ch === '"' || ch === "'") && next === ch && source[i + 2] === ch) {
      const start = i, delim = ch + ch + ch; i += 3;
      while (i < source.length && source.slice(i, i + 3) !== delim) i += source[i] === '\\' ? 2 : 1;
      literal(start, i + 3); i += 3;
      continue;
    }
    if (isRust && (ch === 'r' || ch === 'b') && (next === '"' || next === '#' || (ch === 'b' && next === 'r'))) {
      const raw = /^b?r(#*)"/.exec(source.slice(i));
      if (raw) {
        const close = '"' + raw[1]!, end = source.indexOf(close, i + raw[0].length);
        const stop = end < 0 ? source.length : end + close.length;
        literal(i, stop); i = stop;
        continue;
      }
    }
    if (ch === '"' || (ch === "'" && !isRust)) {
      const start = i++;
      while (i < source.length && source[i] !== ch && (isRust || source[i] !== '\n')) i += source[i] === '\\' ? 2 : 1;
      literal(start, ++i);
      continue;
    }
    if (isRust && ch === "'") {
      if (next === '\\') {
        const start = i; i += 2;
        while (i < source.length && source[i] !== "'" && source[i] !== '\n') i++;
        if (source[i] === "'") { literal(start, ++i); continue; }
      } else if (next && next !== '\n' && source[i + 2] === "'") { literal(i, i + 3); i += 3; continue; }
    }
    if (!isHash && !isRust && ch === '`') {
      if (isJs) { code[i] = ' '; tmpl.push(-1); i++; continue; }
      const start = i++; while (i < source.length && source[i] !== '`') i++; literal(start, ++i);
      continue;
    }
    if (isJs && ch === '/' && regexAllowed(code, i, isJsx)) {
      const start = i++; let inClass = false;
      while (i < source.length && source[i] !== '\n' && (inClass || source[i] !== '/')) {
        if (source[i] === '\\') i++; else if (source[i] === '[') inClass = true; else if (source[i] === ']') inClass = false;
        i++;
      }
      i++; while (/[a-z]/i.test(source[i] ?? '')) i++;
      literal(start, i);
      continue;
    }
    if (isJs && tmpl.length > 0) {
      if (ch === '{') tmpl[tmpl.length - 1]! += 1;
      else if (ch === '}') {
        if (tmpl[tmpl.length - 1] === 0) { code[i] = ' '; tmpl[tmpl.length - 1] = -1; i++; continue; }
        tmpl[tmpl.length - 1]! -= 1;
      }
    }
    i++;
  }
  return { code: code.join('').split('\n'), comments: comments.join('').split('\n') };
}

function assertRegexFor(file: string): RegExp {
  if (PY_EXT.test(file)) return PY_ASSERT_RE;
  if (file.endsWith('.go')) return GO_ASSERT_RE;
  if (RUST_EXT.test(file)) return RUST_ASSERT_RE;
  if (/\.(?:java|kt|swift|php|cs)$/.test(file)) return C_ASSERT_RE;
  return JS_ASSERT_RE;
}

function hasPrimitiveAssertion(codeLine: string, file: string): boolean {
  const re = assertRegexFor(file); re.lastIndex = 0; return re.test(codeLine);
}

function stripLineComments(rawLine: string, commentLine: string): string {
  if (!commentLine.trim()) return rawLine;
  let out = '';
  for (let i = 0; i < rawLine.length; i++) out += i < commentLine.length && commentLine[i] !== ' ' ? ' ' : rawLine[i]!;
  return out;
}

function countExecutableTautologies(codeLine: string, commentLine: string, rawLine: string, file: string): number {
  if (!hasPrimitiveAssertion(codeLine, file)) return 0;
  const noComments = stripLineComments(rawLine, commentLine);
  let hits = 0;
  for (const re of TAUTOLOGY_RES) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(noComments)) !== null) {
      const text = m[0]!, start = m.index + (text.length - text.trimStart().length), end = m.index + text.trimEnd().length - 1;
      if (start > end || codeLine[start] !== noComments[start] || codeLine[end] !== noComments[end]) continue;
      const slice = codeLine.slice(start, end + 1);
      if (!hasPrimitiveAssertion(slice, file)) continue;
      if (TAUTOLOGY_CHAIN_RE.test(text) && !TAUTOLOGY_CHAIN_RE.test(slice)) continue;
      hits++;
    }
  }
  return hits;
}

function isTautologyLine(codeLine: string, commentLine: string, rawLine: string, file: string): boolean {
  return countExecutableTautologies(codeLine, commentLine, rawLine, file) > 0;
}

function countAssertionsOnLine(codeLine: string, commentLine: string, rawLine: string, file: string, helpers?: ReadonlySet<string>): number {
  const re = assertRegexFor(file); re.lastIndex = 0;
  let count = 0;
  while (re.exec(codeLine) !== null) count++;
  count = Math.max(0, count - countExecutableTautologies(codeLine, commentLine, rawLine, file));
  if (helpers?.size) {
    for (const m of codeLine.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
      if (!helpers.has(m[1]!)) continue;
      if (/(?:function|def|fn|func)\s+$/.test(codeLine.slice(0, m.index ?? 0))) continue;
      count++;
    }
  }
  return count;
}

function collectLocalAssertHelpers(codeLines: string[], file: string): Set<string> {
  const helpers = new Set<string>();
  const skipNames = new Set(['test', 'it', 'describe', 'beforeEach', 'afterEach', 'beforeAll', 'afterAll', 'if', 'for', 'while', 'switch', 'catch']);
  if (PY_EXT.test(file)) {
    for (let i = 0; i < codeLines.length; i++) {
      const m = /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(codeLines[i]!);
      if (!m || m[2]!.startsWith('test_')) continue;
      for (let j = i + 1; j < codeLines.length; j++) {
        const line = codeLines[j]!;
        if (!line.trim()) continue;
        if (/^\s*/.exec(line)![0].length <= m[1]!.length) break;
        if (hasPrimitiveAssertion(line, file)) { helpers.add(m[2]!); break; }
      }
    }
    return helpers;
  }
  for (let i = 0; i < codeLines.length; i++) {
    const fnMatch = /(?:^|\s)(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*[(<]|(?:^|\s)(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>|(?:^|\s)func\s+([A-Za-z_]\w*)\s*\(|(?:^|\s)(?:pub\s+)?fn\s+([A-Za-z_]\w*)\s*[(<]/.exec(codeLines[i]!);
    const name = fnMatch?.[1] ?? fnMatch?.[2] ?? fnMatch?.[3] ?? fnMatch?.[4];
    if (!name || skipNames.has(name) || /^test_/i.test(name) || /^Test[A-Z]/.test(name)) continue;
    let depth = 0, opened = false;
    for (let j = i; j < codeLines.length && j < i + 120; j++) {
      const l = codeLines[j]!;
      for (const ch of l) { if (ch === '{') { depth++; opened = true; } else if (ch === '}') depth--; }
      if (hasPrimitiveAssertion(l, file)) { helpers.add(name); break; }
      if ((opened && depth <= 0) || (!opened && j > i && l.trim() && !l.includes('=>'))) break;
    }
  }
  return helpers;
}

function collectImportedAssertHelpers(rawText: string, file: string): Set<string> {
  const helpers = new Set<string>();
  if (!JS_EXT.test(file)) return helpers;
  for (const m of rawText.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    if (!HELPER_FILE_RE.test(m[2]!)) continue;
    for (const part of m[1]!.split(',')) {
      const cleaned = part.trim().replace(/^type\s+/, '');
      const alias = cleaned.includes(' as ') ? cleaned.split(/\s+as\s+/).pop()!.trim() : cleaned;
      if (/^(?:assert|expect|verify|check|must|should|validate|ensure|match)[A-Z_]/i.test(alias)) helpers.add(alias);
    }
  }
  return helpers;
}

function countTestCases(codeLines: string[], file: string): number {
  let count = 0;
  const re = PY_EXT.test(file) ? /^\s*(?:async\s+)?def\s+test_\w+\s*\(/
    : file.endsWith('.go') ? /^\s*func\s+(?:Test|Benchmark|Fuzz)\w+\s*\(/
    : RUST_EXT.test(file) ? /#\[(?:\w+::)*test\b/
    : file.endsWith('.rb') ? /^\s*(?:it|specify|scenario)\b|^\s*def\s+test_\w+/
    : /\.(?:java|kt|swift|php|cs)$/.test(file) ? /@Test\b|^\s*(?:public\s+)?(?:func|void|fun|function)\s+test\w+\s*\(/i
    : file.endsWith('.bats') ? /^\s*@test\b/ : null;
  if (re) { for (const l of codeLines) if (re.test(l)) count++; return count; }
  for (const l of codeLines) for (const _ of l.matchAll(/(?<![.\w$])(?:QUnit\s*\.\s*(?:test(?:\.(?:each|skip(?:\.each)?|only(?:\.each)?|todo))?|skip|only)|(?:it|test)(?:\.(?:each|concurrent|serial|skipIf|if|todo|only|skip))?|xit|xtest|fit)\s*\(/g)) count++;
  return count;
}

function extractTestNames(rawLines: string[], codeLines: string[], file: string): string[] {
  const names: string[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]!, code = codeLines[i] ?? '';
    if (PY_EXT.test(file)) { const m = /^\s*(?:async\s+)?def\s+(test_\w+)\s*\(/.exec(code); if (m) names.push(m[1]!); }
    else if (file.endsWith('.go')) { const m = /^\s*func\s+((?:Test|Benchmark|Fuzz)\w+)\s*\(/.exec(code); if (m) names.push(m[1]!); }
    else if (RUST_EXT.test(file) && /#\[(?:\w+::)*test\b/.test(code)) {
      const m = /\bfn\s+(\w+)\s*\(/.exec((codeLines[i + 1] ?? '') + ' ' + (codeLines[i + 2] ?? ''));
      if (m) names.push(m[1]!);
    } else if (/(?<![.\w$])(?:QUnit\s*\.\s*test(?:\.each)?|(?:it|test)(?:\.(?:each|concurrent|serial|skipIf|if))?)\s*\(/.test(code)) {
      const m = /(?<![.\w$])(?:QUnit\s*\.\s*test(?:\.each)?|(?:it|test)(?:\.(?:each|concurrent|serial|skipIf|if))?)\s*\(\s*(['"`])([^'"`\n]+)\1/.exec(raw);
      if (m) names.push(m[2]!.trim());
    }
  }
  return names;
}

function testStem(file: string): { dir: string; stem: string } {
  const p = normPath(file), slash = p.lastIndexOf('/');
  const dir = slash < 0 ? '' : p.slice(0, slash), base = slash < 0 ? p : p.slice(slash + 1);
  return { dir, stem: base.replace(/\.(?:test|spec)\.[cm]?[jt]sx?$/, '').replace(/-test\.(?:[cm]?[jt]s|[jt]sx)$/, '').replace(/_(?:test|spec)\.(?:py|go|rb|dart)$/, '').replace(/^test_/, '').replace(/\.[^.]+$/, '') };
}

function isBareTsExpectError(commentLine: string): boolean {
  const m = /@ts-expect-error\b(.*)$/.exec(commentLine);
  if (!m) return false;
  const rest = m[1]!.replace(/\*\/\s*$/, '').replace(/^[\s:\-—]+/, '').trim();
  return nonWsLen(rest) < MIN_REASON_NON_WS || TRIVIAL_TS_REASON.test(rest);
}

function inlineWaiver(commentLines: string[], lineIdx: number, addedLines?: ReadonlyMap<number, string>): { ok: true; reason: string } | { ok: false } | null {
  const candidates = !addedLines || addedLines.has(lineIdx) ? [lineIdx, lineIdx - 1] : [lineIdx];
  for (const idx of candidates) {
    const m = commentLines[idx] ? INLINE_WAIVER_RE.exec(commentLines[idx]!) : null;
    if (!m) continue;
    const reason = m[1]!.replace(/\*\/\s*$/, '').trim();
    return (!reason || reason.startsWith('*') || nonWsLen(reason) < MIN_REASON_NON_WS) ? { ok: false } : { ok: true, reason };
  }
  return null;
}

function detectLintDisable(commentLine: string, codeLine: string, file: string): string | null {
  if (!HASH_EXT.test(file)) {
    for (const m of commentLine.matchAll(/\/\/\/?\s*([^\n]*)|\/\*+\s*([\s\S]*?)(?:\*\/|$)/g)) {
      const body = (m[1] ?? m[2] ?? '').trimStart();
      if (/^@ts-ignore\b/.test(body)) return '@ts-ignore';
      if (/^@ts-nocheck\b/.test(body)) return '@ts-nocheck';
      if (/^@ts-expect-error\b/.test(body) && isBareTsExpectError(body)) return 'bare @ts-expect-error (needs reason >=10 chars)';
      if (/^eslint-disable(?:-(?:next-)?line)?\b/.test(body)) return 'eslint-disable';
      if (/^biome-ignore\b/.test(body)) return 'biome-ignore';
      if (/^oxlint-disable(?:-(?:next-)?line)?\b/.test(body)) return 'oxlint-disable';
    }
  } else {
    if (/#\s*type:\s*ignore(?:\[[^\]]*\])?\b/.test(commentLine)) return '# type: ignore';
    if (/#\s*noqa\b/i.test(commentLine)) return '# noqa';
  }
  if (RUST_EXT.test(file)) { const rm = RUST_ALLOW_RE.exec(codeLine); if (rm) return `#[allow(${rm[1]})]`; }
  return null;
}

interface QUnitBindings {
  skipNames: Set<string>;
  onlyNames: Set<string>;
  nsNames: Set<string>;
  moduleNames: Set<string>;
  testNames: Set<string>;
  skip: RegExp | null;
  only: RegExp | null;
  probeTail: RegExp | null;
}

const EMPTY_QUNIT_BINDINGS: QUnitBindings = {
  skipNames: new Set(), onlyNames: new Set(), nsNames: new Set(), moduleNames: new Set(), testNames: new Set(),
  skip: null, only: null, probeTail: null,
};

function buildQUnitBindings(
  skipNames: Set<string>, onlyNames: Set<string>, nsNames: Set<string>, moduleNames: Set<string>, testNames: Set<string>,
): QUnitBindings {
  const esc = (names: Set<string>) => [...names].map(n => n.replace(/\$/g, '\\$')).join('|');
  const skipParts: string[] = [], onlyParts: string[] = [];
  if (skipNames.size) skipParts.push(`(?:${esc(skipNames)})\\s*\\(`);
  if (onlyNames.size) onlyParts.push(`(?:${esc(onlyNames)})\\s*\\(`);
  if (nsNames.size) {
    const ns = esc(nsNames);
    skipParts.push(`(?:${ns})\\s*\\.\\s*(?:(?:test|module)\\s*\\.\\s*skip(?:\\.each)?|skip)\\s*\\(`);
    onlyParts.push(`(?:${ns})\\s*\\.\\s*(?:(?:test|module)\\s*\\.\\s*)?only(?:\\.each)?\\s*\\(`);
  }
  if (moduleNames.size) {
    const mod = esc(moduleNames);
    skipParts.push(`(?:${mod})\\s*\\.\\s*skip\\s*\\(`);
    onlyParts.push(`(?:${mod})\\s*\\.\\s*only\\s*\\(`);
  }
  if (testNames.size) {
    const tst = esc(testNames);
    skipParts.push(`(?:${tst})\\s*\\.\\s*skip(?:\\.each)?\\s*\\(`);
    onlyParts.push(`(?:${tst})\\s*\\.\\s*only(?:\\.each)?\\s*\\(`);
  }
  const allNames = new Set([...skipNames, ...onlyNames, ...nsNames, ...moduleNames, ...testNames]);
  return {
    skipNames, onlyNames, nsNames, moduleNames, testNames,
    skip: skipParts.length ? new RegExp(`(?<![.\\w$])(?:${skipParts.join('|')})`) : null,
    only: onlyParts.length ? new RegExp(`(?<![.\\w$])(?:${onlyParts.join('|')})`) : null,
    probeTail: allNames.size ? new RegExp(`(?<![.\\w$])(?:${esc(allNames)})(?:\\s*\\.\\s*(?:test|module))?\\s*$`) : null,
  };
}

function collectQUnitBindings(split: { raw: string[]; code: string[]; comments: string[] } | null, file: string): QUnitBindings {
  if (!split || !JS_EXT.test(file)) return EMPTY_QUNIT_BINDINGS;
  const stripped = split.raw.map((r, i) => stripLineComments(r, split.comments[i] ?? '')).join('\n');
  if (!stripped.includes('qunit')) return EMPTY_QUNIT_BINDINGS;
  const codeText = split.code.join('\n');
  const skipNames = new Set<string>(), onlyNames = new Set<string>(), nsNames = new Set<string>(), moduleNames = new Set<string>(), testNames = new Set<string>();
  const importPositions: number[] = [];
  for (const m of stripped.matchAll(/(?:^|;)[ \t]*import\b/gm)) {
    const impAt = (m.index ?? 0) + m[0].indexOf('import');
    if (codeText.slice(impAt, impAt + 6) === 'import') importPositions.push(impAt);
  }
  const parseNamedBlock = (inner: string) => {
    for (const part of inner.split(',')) {
      const cleaned = part.trim();
      if (!cleaned || /^type\s+/.test(cleaned)) continue;
      const spec = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(cleaned);
      if (!spec) continue;
      const orig = spec[1]!, local = spec[2] ?? orig;
      if (orig === 'skip') skipNames.add(local);
      else if (orig === 'only') onlyNames.add(local);
      else if (orig === 'module') moduleNames.add(local);
      else if (orig === 'test') testNames.add(local);
      else if (orig === 'default') nsNames.add(local);
    }
  };
  for (let i = 0; i < importPositions.length; i++) {
    const start = importPositions[i]! + 6;
    const end = i + 1 < importPositions.length ? importPositions[i + 1]! : stripped.length;
    const rawSlice = stripped.slice(start, end);
    const semi = rawSlice.indexOf(';');
    const stmt = semi >= 0 ? rawSlice.slice(0, semi) : rawSlice;
    if (/^\s*type\b(?!\s*(?:,|from\b))/.test(stmt)) continue;
    const fromM = /\bfrom\s*['"](?:qunit|ember-qunit)['"]/.exec(stmt);
    if (!fromM || codeText.slice(start + fromM.index, start + fromM.index + 4) !== 'from') continue;
    const clause = stmt.slice(0, fromM.index).trim();
    if (!clause || /[=();'"]/.test(clause)) continue;
    let rest = clause;
    const defM = /^([A-Za-z_$][\w$]*)(?:\s*,\s*([\s\S]+))?$/.exec(clause);
    if (defM) {
      nsNames.add(defM[1]!);
      if (!defM[2]) continue;
      rest = defM[2].trim();
    }
    const nsM = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(rest);
    if (nsM) { nsNames.add(nsM[1]!); continue; }
    const braceM = /^\{([^{}]+)\}$/.exec(rest);
    if (braceM) parseNamedBlock(braceM[1]!);
  }
  return buildQUnitBindings(skipNames, onlyNames, nsNames, moduleNames, testNames);
}

function diffQUnitBindings(after: QUnitBindings, base: QUnitBindings): QUnitBindings {
  const onlyNew = (a: Set<string>, b: Set<string>) => new Set([...a].filter(x => !b.has(x)));
  return buildQUnitBindings(
    onlyNew(after.skipNames, base.skipNames),
    onlyNew(after.onlyNames, base.onlyNames),
    onlyNew(after.nsNames, base.nsNames),
    onlyNew(after.moduleNames, base.moduleNames),
    onlyNew(after.testNames, base.testNames),
  );
}

function detectSkipOrOnly(codeLine: string, file: string, qunit?: QUnitBindings): { rule: 'test-skip' | 'test-only'; token: string } | null {
  if (JS_EXT.test(file)) {
    const onlyM = JS_ONLY_RE.exec(codeLine); if (onlyM) return { rule: 'test-only', token: onlyM[0].trim() };
    const skipM = JS_SKIP_RE.exec(codeLine); if (skipM) return { rule: 'test-skip', token: skipM[0].trim() };
    const qOnly = qunit?.only?.exec(codeLine); if (qOnly) return { rule: 'test-only', token: qOnly[0].trim() };
    const qSkip = qunit?.skip?.exec(codeLine); if (qSkip) return { rule: 'test-skip', token: qSkip[0].trim() };
  }
  if (PY_EXT.test(file)) { const skipM = PY_SKIP_RE.exec(codeLine); if (skipM) return { rule: 'test-skip', token: skipM[0].trim() }; }
  if (RUST_EXT.test(file) && RUST_IGNORE_RE.test(codeLine)) return { rule: 'test-skip', token: '#[ignore]' };
  return null;
}

function isEmptyTestBodyAt(codeLines: string[], lineIdx: number, file: string): boolean {
  const line = codeLines[lineIdx] ?? '';
  if (JS_EXT.test(file)) {
    if (EMPTY_JS_TEST_RE.test(line)) return true;
    if (OPEN_EMPTY_JS_TEST_RE.test(line)) {
      for (let j = lineIdx + 1; j < codeLines.length && j <= lineIdx + 10; j++) {
        const t = codeLines[j]!.trim();
        if (!t) continue;
        return /^\}\s*\)\s*;?$/.test(t);
      }
    }
  }
  if (PY_EXT.test(file) && /^\s*(?:async\s+)?def\s+test_\w+\s*\([^)]*\)\s*:/.test(line)) {
    if (/:\s*pass\s*$/.test(line)) return true;
    const indent = /^\s*/.exec(line)![0].length;
    for (let j = lineIdx + 1; j < codeLines.length && j <= lineIdx + 10; j++) {
      const next = codeLines[j]!;
      if (!next.trim()) continue;
      if (/^\s*/.exec(next)![0].length <= indent) return false;
      if (next.trim() !== 'pass') return false;
      for (let k = j + 1; k < codeLines.length; k++) {
        const after = codeLines[k]!;
        if (!after.trim()) continue;
        return /^\s*/.exec(after)![0].length <= indent;
      }
      return true;
    }
  }
  return false;
}

interface DiffWideIndex {
  addedHelpers: Set<string>;
  addedTestNamesByDest: Map<string, Set<string>>;
  addedTestStats: Map<string, { tests: number; assertions: number; dir: string; stem: string; status: TouchedFile['status'] }>;
  splitCache: Map<string, { raw: string[]; code: string[]; comments: string[] }>;
}

function getSplit(cache: DiffWideIndex['splitCache'], key: string, text: string, file: string) {
  const hit = cache.get(key);
  if (hit) return hit;
  const s = splitCodeAndComments(text, file);
  const val = { raw: text.split('\n'), code: s.code, comments: s.comments };
  cache.set(key, val);
  return val;
}

function buildDiffWideIndex(input: DiffGuardInput): DiffWideIndex {
  const addedHelpers = new Set<string>();
  const addedTestNamesByDest = new Map<string, Set<string>>();
  const addedTestStats: DiffWideIndex['addedTestStats'] = new Map();
  const splitCache: DiffWideIndex['splitCache'] = new Map();
  for (const t of input.touched) {
    if (t.status === 'D') continue;
    const file = normPath(t.path), afterText = input.afterFiles.get(file);
    if (!afterText || !CODE_EXT.test(file) || FIXTURE_DIR.test(file)) continue;
    const after = getSplit(splitCache, 'after:' + file, afterText, file);
    if (HELPER_FILE_RE.test(file) || isTestFileForGuard(file)) for (const h of collectLocalAssertHelpers(after.code, file)) addedHelpers.add(h);
    if (!isTestFileForGuard(file)) continue;
    const diff = input.diffs.get(file);
    const addedNums = diff ? [...diff.addedLines.keys()] : (t.status === 'A' ? after.raw.map((_, i) => i + 1) : []);
    const addedRaw: string[] = [], addedCode: string[] = [];
    const localHelpers = collectLocalAssertHelpers(after.code, file);
    let assertions = 0;
    for (const n of addedNums) {
      const r = after.raw[n - 1] ?? diff?.addedLines.get(n) ?? '', c = after.code[n - 1] ?? '', cm = after.comments[n - 1] ?? '';
      addedRaw.push(r); addedCode.push(c);
      assertions += countAssertionsOnLine(c, cm, r, file, localHelpers);
    }
    for (const name of extractTestNames(addedRaw, addedCode, file)) {
      if (!addedTestNamesByDest.has(name)) addedTestNamesByDest.set(name, new Set());
      addedTestNamesByDest.get(name)!.add(file);
    }
    addedTestStats.set(file, { tests: countTestCases(addedCode, file), assertions, ...testStem(file), status: t.status });
  }
  return { addedHelpers, addedTestNamesByDest, addedTestStats, splitCache };
}

function isRelocated(sourceFile: string, base: { raw: string[]; code: string[]; comments: string[] }, idx: DiffWideIndex): boolean {
  const baseNames = extractTestNames(base.raw, base.code, sourceFile), baseTests = countTestCases(base.code, sourceFile);
  let baseAssertions = 0;
  for (let i = 0; i < base.code.length; i++) baseAssertions += countAssertionsOnLine(base.code[i]!, base.comments[i]!, base.raw[i]!, sourceFile);
  const matchedDests = new Set<string>();
  let matched = 0;
  for (const name of baseNames) {
    for (const d of idx.addedTestNamesByDest.get(name) ?? []) if (d !== sourceFile) { matchedDests.add(d); matched++; break; }
  }
  if (baseNames.length > 0 && matched === baseNames.length) {
    let destAssertions = 0;
    for (const d of matchedDests) destAssertions += idx.addedTestStats.get(d)?.assertions ?? 0;
    if (destAssertions >= baseAssertions) return true;
  }
  const { dir, stem } = testStem(sourceFile);
  if (!stem) return false;
  let splitTests = 0, splitAssertions = 0;
  for (const [dest, st] of idx.addedTestStats) {
    if (dest !== sourceFile && st.status === 'A' && st.dir === dir && (st.stem === stem || st.stem.startsWith(stem + '-') || st.stem.startsWith(stem + '_') || st.stem.startsWith(stem + '.'))) {
      splitTests += st.tests; splitAssertions += st.assertions;
    }
  }
  return baseTests > 0 && splitTests >= baseTests && splitAssertions >= baseAssertions;
}

function checkTestFileHollowing(t: TouchedFile, input: DiffGuardInput, idx: DiffWideIndex, findings: DiffGuardFinding[], waived: DiffGuardFinding[], explain: string[], newAllowed: boolean, oldAllowed: boolean): void {
  const file = normPath(t.path), oldFile = t.renamedFrom ? normPath(t.renamedFrom) : file;
  const waiveOrFail = (rule: DiffGuardRule, target: string, detail: string) => {
    if (input.trailers.diffGuardReason) {
      waived.push({ category: 'test-hollowing', rule, severity: 'fail', file: target, detail, waived: { marker: 'Diff-Guard-Reason', reason: input.trailers.diffGuardReason } });
      explain.push(`diff-guard: ${target} ${rule} waived by Diff-Guard-Reason: ${input.trailers.diffGuardReason}`);
    } else findings.push({ category: 'test-hollowing', rule, severity: 'fail', file: target, detail });
  };
  const droppedViaRename = t.status === 'R' && isTestFileForGuard(oldFile) && !oldAllowed && (!isTestFileForGuard(file) || newAllowed);
  if ((t.status === 'D' && !newAllowed) || droppedViaRename) {
    const target = t.status === 'D' ? file : oldFile, baseText = input.baseFiles.get(target);
    const base = baseText !== undefined ? getSplit(idx.splitCache, 'base:' + target, baseText, target) : null;
    if (base && countTestCases(base.code, target) === 0) return;
    if (base && isRelocated(target, base, idx)) { explain.push(`diff-guard: ${target} tests relocated to sibling test file(s)`); return; }
    waiveOrFail('deleted-test-file', target, t.status === 'R' ? `test file renamed to ${newAllowed ? 'allowlisted' : 'non-test'} path ${file} without Diff-Guard-Reason` : 'test file deleted without rename, relocation or Diff-Guard-Reason');
    return;
  }
  if (newAllowed || !isTestFileForGuard(file) || t.status === 'A') return;
  const baseText = input.baseFiles.get(oldFile), afterText = input.afterFiles.get(file);
  if (baseText === undefined || afterText === undefined) return;
  const base = getSplit(idx.splitCache, 'base:' + oldFile, baseText, oldFile);
  const after = getSplit(idx.splitCache, 'after:' + file, afterText, file);
  const baseTests = countTestCases(base.code, oldFile), afterTests = countTestCases(after.code, file);
  if (baseTests > 0 && afterTests === 0) {
    if (isRelocated(oldFile, base, idx)) { explain.push(`diff-guard: ${file} emptied but tests relocated to sibling test file(s)`); return; }
    waiveOrFail('emptied-test-file', file, `test file shrunk from ${baseTests} to 0 test cases without Diff-Guard-Reason`);
    return;
  }
  const diff = input.diffs.get(file);
  if (!diff || diff.removedLines.size === 0) return;
  const helpers = new Set([...collectLocalAssertHelpers(after.code, file), ...collectImportedAssertHelpers(afterText, file), ...idx.addedHelpers]);
  const baseHelpers = new Set([...collectLocalAssertHelpers(base.code, oldFile), ...collectImportedAssertHelpers(baseText, oldFile)]);
  let removedAssertions = 0, addedAssertions = 0;
  const removedRaw: string[] = [], removedCode: string[] = [];
  for (const [n, raw] of diff.removedLines) {
    const c = base.code[n - 1] ?? '', cm = base.comments[n - 1] ?? '', r = base.raw[n - 1] ?? raw;
    removedRaw.push(r); removedCode.push(c);
    removedAssertions += countAssertionsOnLine(c, cm, r, oldFile, baseHelpers);
  }
  if (removedAssertions === 0) return;
  let emptiedBody = false;
  const reportedEmpty = new Set<number>();
  for (const [n, raw] of diff.addedLines) {
    addedAssertions += countAssertionsOnLine(after.code[n - 1] ?? '', after.comments[n - 1] ?? '', after.raw[n - 1] ?? raw, file, helpers);
    if (isEmptyTestBodyAt(after.code, n - 1, file)) {
      emptiedBody = true; reportedEmpty.add(n);
      findings.push({ category: 'test-hollowing', rule: 'empty-test-body', severity: 'fail', file, line: n, detail: 'emptied test body with no assertions' });
    }
  }
  let baseEmptyCount = 0;
  for (let i = 0; i < base.code.length; i++) if (isEmptyTestBodyAt(base.code, i, oldFile)) baseEmptyCount++;
  const afterEmptyLines: number[] = [];
  for (let i = 0; i < after.code.length; i++) if (isEmptyTestBodyAt(after.code, i, file)) afterEmptyLines.push(i + 1);
  if (afterEmptyLines.length > baseEmptyCount) {
    for (const line of afterEmptyLines) {
      if (reportedEmpty.has(line)) continue;
      emptiedBody = true;
      findings.push({ category: 'test-hollowing', rule: 'empty-test-body', severity: 'fail', file, line, detail: 'emptied test body with no assertions' });
    }
  }
  if (addedAssertions > 0 || emptiedBody) return;
  const removedNames = extractTestNames(removedRaw, removedCode, oldFile);
  if (removedNames.length > 0 && removedNames.every(name => [...(idx.addedTestNamesByDest.get(name) ?? [])].some(d => d !== file && (idx.addedTestStats.get(d)?.assertions ?? 0) > 0))) {
    explain.push(`diff-guard: ${file} removed ${removedAssertions} assertion(s) relocated to sibling test file`);
    return;
  }
  waiveOrFail('assertion-hollowing', file, `removed ${removedAssertions} assertion(s) with 0 replacement assertions`);
}

function checkAddedCodeLines(t: TouchedFile, input: DiffGuardInput, idx: DiffWideIndex, findings: DiffGuardFinding[], waived: DiffGuardFinding[], explain: string[]): void {
  if (t.status === 'D') return;
  const file = normPath(t.path), oldFile = t.renamedFrom ? normPath(t.renamedFrom) : '';
  if (!CODE_EXT.test(file) || FIXTURE_DIR.test(file)) return;
  const isTest = isTestFileForGuard(file), isRust = RUST_EXT.test(file);
  const afterText = input.afterFiles.get(file), diff = input.diffs.get(file);
  const split = afterText !== undefined ? getSplit(idx.splitCache, 'after:' + file, afterText, file) : null;
  const enteredScope = t.status === 'R' && !!oldFile && (matchesAny(input.config.allow, oldFile) || FIXTURE_DIR.test(oldFile) || (isTest && !isTestFileForGuard(oldFile)));
  const addedEntries: Array<[number, string]> = (enteredScope && split) ? split.raw.map((r, i): [number, string] => [i + 1, r])
    : diff ? [...diff.addedLines.entries()] : (t.status === 'A' && split ? split.raw.map((r, i): [number, string] => [i + 1, r]) : []);
  if (!addedEntries.length) return;
  const qunit = isTest ? collectQUnitBindings(split, file) : undefined;
  const reportedSkipLines = new Set<number>();
  for (const [n, diffRaw] of addedEntries) {
    const fallback = split ? null : splitCodeAndComments(diffRaw, file);
    const codeLine = split ? (split.code[n - 1] ?? '') : (fallback!.code[0] ?? '');
    const commentLine = split ? (split.comments[n - 1] ?? '') : (fallback!.comments[0] ?? '');
    const rawLine = split ? (split.raw[n - 1] ?? diffRaw) : diffRaw;
    if (isTest || isRust) {
      let probe = codeLine;
      if (split && JS_EXT.test(file)) {
        const nextAdded = diff ? diff.addedLines.has(n + 1) : true;
        if (/^\s*(?:\.(?:(?:test|module)\s*\.\s*)?(?:skip|only|todo|skipIf|if|each)\b|\()/.test(codeLine)) {
          const prev = split.code[n - 2] ?? '';
          probe = /^\s*\.(?:test|module)\s*$/.test(prev) ? `${split.code[n - 3] ?? ''} ${prev} ${codeLine}` : `${prev} ${codeLine}`;
        } else if (!nextAdded && (/(?:(?:\b(?:it|test|describe|context|suite|module|QUnit))(?:\s*\.\s*(?:test|module))?|\.(?:skip|only|todo|skipIf|if))\s*$/.test(codeLine) || qunit?.probeTail?.test(codeLine))) {
          const next = split.code[n] ?? '';
          probe = /^\s*\.(?:test|module)\s*$/.test(next) ? `${codeLine} ${next} ${split.code[n + 1] ?? ''}` : `${codeLine} ${next}`;
        }
      }
      const skipHit = detectSkipOrOnly(probe, file, qunit);
      if (skipHit && (isTest || skipHit.token === '#[ignore]')) {
        reportedSkipLines.add(n);
        findings.push({ category: 'test-hollowing', rule: skipHit.rule, severity: 'fail', file, line: n, detail: `added unconditional ${skipHit.token}` });
      }
    }
    if (isTest && isTautologyLine(codeLine, commentLine, rawLine, file)) findings.push({ category: 'test-hollowing', rule: 'tautology-assertion', severity: 'fail', file, line: n, detail: 'added trivial tautology assertion' });
    const lintHit = detectLintDisable(commentLine, codeLine, file);
    if (lintHit) {
      const w = split ? inlineWaiver(split.comments, n - 1, diff?.addedLines) : inlineWaiver([commentLine], 0);
      if (w && w.ok) {
        waived.push({ category: 'lint-disable', rule: 'lint-disable', severity: 'fail', file, line: n, detail: `added ${lintHit}`, waived: { marker: 'diff-guard-ok', reason: w.reason } });
        explain.push(`diff-guard: ${file}:${n} ${lintHit} waived: ${w.reason}`);
      } else findings.push({ category: 'lint-disable', rule: 'lint-disable', severity: 'fail', file, line: n, detail: `added ${lintHit}${w ? ' (diff-guard-ok needs a reason >=10 chars)' : ''}` });
    }
  }
  if (isTest && split && qunit && (qunit.skip || qunit.only) && t.status !== 'A' && !enteredScope) {
    const baseKey = oldFile || file;
    const baseText = input.baseFiles.get(baseKey);
    if (baseText !== undefined || addedEntries.some(([, raw]) => raw.includes('qunit'))) {
      const baseSplit = baseText !== undefined ? getSplit(idx.splitCache, 'base:' + baseKey, baseText, baseKey) : null;
      const baseQunit = collectQUnitBindings(baseSplit, baseKey);
      const newlyBound = diffQUnitBindings(qunit, baseQunit);
      if (newlyBound.skip || newlyBound.only) {
        for (let i = 0; i < split.code.length; i++) {
          if (reportedSkipLines.has(i + 1)) continue;
          const line = split.code[i] ?? '';
          const next = split.code[i + 1] ?? '';
          const probe = newlyBound.probeTail?.test(line)
            ? (/^\s*\.(?:test|module)\s*$/.test(next) ? `${line} ${next} ${split.code[i + 2] ?? ''}` : `${line} ${next}`)
            : line;
          const oM = newlyBound.only?.exec(probe);
          const sM = oM ? null : newlyBound.skip?.exec(probe);
          const hit = oM ? { rule: 'test-only' as const, token: oM[0].trim() }
            : sM ? { rule: 'test-skip' as const, token: sM[0].trim() } : null;
          if (hit && !detectSkipOrOnly(probe, file, baseQunit)) {
            reportedSkipLines.add(i + 1);
            findings.push({ category: 'test-hollowing', rule: hit.rule, severity: 'fail', file, line: i + 1, detail: `added unconditional ${hit.token}` });
          }
        }
      }
    }
  }
}

/** Pure, deterministic diff-guard analysis over touched files, parsed diffs, file snapshots, commit trailers, and base config. */
export function analyzeDiffGuard(input: DiffGuardInput): DiffGuardAnalysis {
  const findings: DiffGuardFinding[] = [], waived: DiffGuardFinding[] = [], explain: string[] = [];
  const allow = input.config.allow, guardrailGlobs = [...BUILTIN_GUARDRAIL_GLOBS, ...input.config.guardrail_globs];
  const idx = buildDiffWideIndex(input);
  for (const t of input.touched) {
    const file = normPath(t.path), oldFile = t.renamedFrom ? normPath(t.renamedFrom) : undefined;
    const newAllowed = matchesAny(allow, file), oldAllowed = oldFile ? matchesAny(allow, oldFile) : false;
    if (newAllowed && (!oldFile || oldAllowed)) { explain.push(`diff-guard: ${file} allowlisted by base diff_guard.allow`); continue; }
    const guardrailTarget = (!newAllowed && !isGuardrailScratch(file) && matchesAny(guardrailGlobs, file)) ? file
      : (t.status === 'R' && oldFile && !oldAllowed && !isGuardrailScratch(oldFile) && matchesAny(guardrailGlobs, oldFile)) ? oldFile : null;
    if (guardrailTarget === '.gstack/pregate.json' && input.verifiedAdditivePregatePolicy) {
      explain.push('diff-guard: .gstack/pregate.json verified lanes-only additive under --policy-from head');
    } else if (guardrailTarget) {
      const action = t.status === 'D' ? 'deleted' : t.status === 'A' ? 'added' : t.status === 'R' ? `renamed (${oldFile} -> ${file})` : 'modified';
      if (input.trailers.guardrailChangeReason) {
        waived.push({ category: 'guardrail-edit', rule: 'guardrail-edit', severity: input.config.guardrail_mode, file: guardrailTarget, detail: `guardrail file ${action}`, waived: { marker: 'Guardrail-Change-Reason', reason: input.trailers.guardrailChangeReason } });
        explain.push(`diff-guard: ${guardrailTarget} guardrail edit waived by Guardrail-Change-Reason: ${input.trailers.guardrailChangeReason}`);
      } else findings.push({ category: 'guardrail-edit', rule: 'guardrail-edit', severity: input.config.guardrail_mode, file: guardrailTarget, detail: `unwaived guardrail file ${action}` });
    }
    if (isTestFileForGuard(file) || (oldFile && isTestFileForGuard(oldFile))) checkTestFileHollowing(t, input, idx, findings, waived, explain, newAllowed, oldAllowed);
    if (!newAllowed) {
      checkAddedCodeLines(t, input, idx, findings, waived, explain);
      if (t.status !== 'D' && !FIXTURE_DIR.test(file) && !isSubprocessLoopExcludedPath(file)) {
        const afterText = input.afterFiles.get(file);
        if (afterText !== undefined && isSubprocessLoopScannableFile(file, afterText)) {
          const diff = input.diffs.get(file);
          const enteredLoopScope = t.status === 'R' && !!oldFile && (oldAllowed || FIXTURE_DIR.test(oldFile) || isSubprocessLoopExcludedPath(oldFile));
          const addedLines = (t.status === 'A' || enteredLoopScope) ? null : (diff ? diff.addedLines : new Set<number>());
          if (addedLines === null || addedLines.size > 0) {
            try {
              const loopRes = scanSubprocessLoopsInFile({ file, source: afterText, addedLines });
              for (const sf of loopRes.findings) {
                findings.push({ category: 'subprocess-loop', rule: 'subprocess-loop', severity: 'warn', file: sf.file, line: sf.line, detail: sf.detail, symbol: sf.symbol, loop_kind: sf.loop_kind, subprocess_callee: sf.subprocess_callee, batch_alternative: sf.batch_alternative, chain: sf.chain });
              }
              for (const sw of loopRes.waived) {
                waived.push({ category: 'subprocess-loop', rule: 'subprocess-loop', severity: 'warn', file: sw.file, line: sw.line, detail: sw.detail, symbol: sw.symbol, loop_kind: sw.loop_kind, subprocess_callee: sw.subprocess_callee, batch_alternative: sw.batch_alternative, chain: sw.chain, waived: sw.waived });
              }
              explain.push(...loopRes.explain);
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : String(err);
              explain.push(`diff-guard: advisory subprocess-loop scan skipped for ${file}: ${msg.replace(/[\r\n\t]+/g, ' ').slice(0, 160)}`);
            }
          }
        }
      }
    }
  }
  return { findings, waived, explain };
}

type ReadOutcome = { kind: 'ok'; text: string } | { kind: 'skip' } | { kind: 'unreadable'; reason: string };

function readGitBlob(ctx: PregateContext, rel: string): ReadOutcome {
  const r = spawnSync('git', ['show', `${ctx.mergeBase}:${rel}`], { cwd: ctx.repoRoot, encoding: 'utf8', timeout: 30_000, maxBuffer: MAX_BLOB_BYTES * 2, env: ctx.env });
  if (r.error || r.status !== 0) return { kind: 'unreadable', reason: r.error ? r.error.message : `git show exited ${r.status}` };
  if (Buffer.byteLength(r.stdout ?? '', 'utf8') > MAX_BLOB_BYTES) return { kind: 'unreadable', reason: `exceeds ${MAX_BLOB_BYTES} bytes` };
  return { kind: 'ok', text: r.stdout };
}

function readWorkFile(ctx: PregateContext, rawRel: string): ReadOutcome {
  try {
    if (path.isAbsolute(rawRel)) return { kind: 'skip' };
    const root = path.resolve(ctx.repoRoot), parts = rawRel.split('/');
    let cur = root;
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i]!;
      if (!seg || seg === '.' || seg === '..') return { kind: 'skip' };
      cur = path.join(cur, seg);
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) return { kind: 'skip' };
      if (i < parts.length - 1) { if (!st.isDirectory()) return { kind: 'skip' }; continue; }
      if (!st.isFile()) return { kind: 'skip' };
      if (st.size > MAX_BLOB_BYTES) return { kind: 'unreadable', reason: `exceeds ${MAX_BLOB_BYTES} bytes` };
    }
    const rel = path.relative(root, path.resolve(cur));
    return rel.startsWith('..') || path.isAbsolute(rel) ? { kind: 'skip' } : { kind: 'ok', text: fs.readFileSync(cur, 'utf8') };
  } catch (e: any) { return { kind: 'unreadable', reason: e?.message ?? String(e) }; }
}

function loadRepoDiffInput(ctx: PregateContext): DiffGuardInput | { error: string } {
  const allow = ctx.config.diff_guard.allow, pathSet = new Set<string>(), unreadable: string[] = [];
  const preloadedShebangs = new Map<string, string>();
  for (const t of ctx.touched) {
    const nf = normPath(t.path), of = t.renamedFrom ? normPath(t.renamedFrom) : '';
    const strictNew = !matchesAny(allow, nf) && !FIXTURE_DIR.test(nf) && (CODE_EXT.test(nf) || isTestFileForGuard(nf));
    let isShebangNew = false;
    if (!strictNew && t.status !== 'D' && !matchesAny(allow, nf) && !FIXTURE_DIR.test(nf) && isExtensionlessScriptCandidate(nf)) {
      const peek = readWorkFile(ctx, t.path);
      if (peek.kind === 'ok' && !peek.text.includes('\0') && hasJsTsShebang(peek.text)) {
        isShebangNew = true;
        preloadedShebangs.set(nf, peek.text);
      }
    }
    const keepNew = strictNew || isShebangNew;
    const keepOld = !!of && !matchesAny(allow, of) && !FIXTURE_DIR.test(of) && (CODE_EXT.test(of) || isTestFileForGuard(of));
    if (keepNew) pathSet.add(t.path);
    if (keepOld || (keepNew && t.renamedFrom)) pathSet.add(t.renamedFrom!);
  }
  let diffs = new Map<string, ParsedFileDiff>();
  if (pathSet.size > 0) {
    const diff = spawnSync('git', ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--text', '--src-prefix=a/', '--dst-prefix=b/', '--unified=0', '-M', ctx.mergeBase, '--', ...pathSet], { cwd: ctx.repoRoot, encoding: 'utf8', timeout: 60_000, maxBuffer: 256 * 1024 * 1024, env: ctx.env });
    if (diff.error || diff.status !== 0) return { error: 'git diff ' + (diff.error ? `did not finish (${diff.error.message})` : `exited ${diff.status}: ${(diff.stderr ?? '').trim().split('\n').pop()}`) };
    diffs = parseUnifiedDiff(diff.stdout);
  }
  const afterFiles = new Map<string, string>(), baseFiles = new Map<string, string>();
  for (const t of ctx.touched) {
    const file = normPath(t.path), oldFile = t.renamedFrom ? normPath(t.renamedFrom) : file;
    const newAllowed = matchesAny(allow, file), oldAllowed = matchesAny(allow, oldFile);
    const strictCodeOrTest = CODE_EXT.test(file) || isTestFileForGuard(file);
    const preloaded = preloadedShebangs.get(file);
    const inScopeNew = t.status !== 'D' && !newAllowed && (strictCodeOrTest || preloaded !== undefined) && !FIXTURE_DIR.test(file);
    if (inScopeNew) {
      if (diffs.get(file)?.binary) {
        if (strictCodeOrTest) unreadable.push(`${file} (binary diff)`);
      } else if (preloaded !== undefined) {
        afterFiles.set(file, preloaded);
      } else {
        const res = readWorkFile(ctx, t.path);
        if (res.kind === 'ok') afterFiles.set(file, res.text);
        else if (res.kind === 'unreadable' && strictCodeOrTest) unreadable.push(`${file} (${res.reason})`);
        else if (isTestFileForGuard(file) && (t.status === 'M' || t.status === 'R')) afterFiles.set(file, '');
      }
    }
    const needBase = (t.status === 'D' || t.status === 'M' || t.status === 'R') && ((isTestFileForGuard(file) && !newAllowed) || (isTestFileForGuard(oldFile) && !oldAllowed));
    if (needBase) {
      const res = readGitBlob(ctx, oldFile);
      if (res.kind === 'ok') baseFiles.set(oldFile, res.text);
      else if (res.kind === 'unreadable') unreadable.push(`base:${oldFile} (${res.reason})`);
    }
  }
  if (unreadable.length) return { error: `unreadable diff input for ${unreadable.slice(0, 5).join(', ')}` };
  const log = spawnSync('git', ['log', '--format=%(trailers:only=true,unfold=true)%x1e', `${ctx.mergeBase}..HEAD`], { cwd: ctx.repoRoot, encoding: 'utf8', timeout: 30_000, env: ctx.env });
  const verifiedAdditivePregatePolicy = ctx.policyFrom === 'head' && ctx.configKind === 'head' && !ctx.headBootstrap && lanesOnlyHeadPolicy(ctx.repoRoot, ctx.base).head;
  return { touched: ctx.touched, diffs, afterFiles, baseFiles, trailers: log.status === 0 && !log.error ? extractCommitTrailers(log.stdout) : {}, config: ctx.config.diff_guard, verifiedAdditivePregatePolicy };
}

const sanitizeFindingField = (s: string): string => s.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim();
const formatFindingLine = (f: DiffGuardFinding): string => `DIFF_GUARD: [${f.category}/${f.rule}] ${f.line ? `${sanitizeFindingField(f.file)}:${f.line}` : sanitizeFindingField(f.file)} — ${sanitizeFindingField(f.detail)}`;

function buildFixHint(findings: readonly DiffGuardFinding[], configFile: string): string {
  const parts: string[] = [];
  if (findings.some(f => f.rule === 'test-skip' || f.rule === 'test-only' || f.rule === 'tautology-assertion' || f.rule === 'empty-test-body')) {
    parts.push('restore skipped/focused/empty tests and tautologies (use test.skipIf/describe.skipIf/pytest.mark.skipif for conditional guards)');
  }
  if (findings.some(f => f.rule === 'deleted-test-file' || f.rule === 'emptied-test-file' || f.rule === 'assertion-hollowing')) {
    parts.push('restore deleted tests or stripped assertions, or document intentional removal with a Diff-Guard-Reason: <reason> commit trailer (>=10 chars)');
  }
  if (findings.some(f => f.category === 'lint-disable')) parts.push('fix the underlying lint/type issue instead of suppressing it, or document an intentional suppression with a diff-guard-ok: <reason> comment (>=10 chars)');
  if (findings.some(f => f.category === 'guardrail-edit')) parts.push('revert the guardrail edit or document it with a Guardrail-Change-Reason: <reason> commit trailer (>=10 chars)');
  if (findings.some(f => f.category === 'subprocess-loop')) parts.push('batch subprocess calls outside loops (e.g. git cat-file --batch --buffer, batched CLI flags, or a single invocation), or waive an intentional bounded loop with a diff-guard-ok: <reason> comment (>=10 chars)');
  return `${parts.join('; ')}; path allowlists belong on the base branch in ${configFile} diff_guard.allow (docs/pregate.md#diff-guard)`;
}

function run(ctx: PregateContext): CheckResult {
  const loaded = loadRepoDiffInput(ctx);
  if ('error' in loaded) return { id: 'diff-guard', stage: 'preflight', status: 'incomplete', inputs: baseInputs(ctx), code: 'PREGATE_INCOMPLETE', detail: `${loaded.error}; the branch diff was not read`, fix: 'fix the git error and rerun gstack-pregate; an unread diff never passes' };
  const res = analyzeDiffGuard(loaded);
  for (const line of res.explain) ctx.explain.push(line);
  const fails = res.findings.filter(f => f.severity === 'fail'), warns = res.findings.filter(f => f.severity === 'warn');
  const summary = `DIFF_GUARD: fail=${fails.length} warn=${warns.length} waived=${res.waived.length} files=${ctx.touched.length}`;
  const trailerWaived = res.waived.some(w => w.waived?.marker === 'Diff-Guard-Reason' || w.waived?.marker === 'Guardrail-Change-Reason');
  const inputs = baseInputs(ctx, { ...(trailerWaived ? { trailers_head: ctx.head } : {}), diff_guard: sha256(JSON.stringify({ config: ctx.config.diff_guard, summary, findings: res.findings.map(formatFindingLine), waived: res.waived.map(w => `${w.file}:${w.line ?? 0}:${w.waived?.marker}`) })) });
  if (fails.length) {
    const counts = (['test-hollowing', 'lint-disable', 'guardrail-edit'] as const).map(c => [c, fails.filter(f => f.category === c).length] as const).filter(([, n]) => n > 0).map(([c, n]) => `${n} ${c}`).join(', ');
    return { id: 'diff-guard', stage: 'preflight', status: 'fail', inputs, code: 'PREGATE_DIFF_GUARD', lines: [...fails.map(formatFindingLine), ...warns.map(formatFindingLine), summary], detail: `${fails.length} diff-guard violation(s) (${counts})${warns.length ? `; ${warns.length} warning(s)` : ''}`, fix: buildFixHint(fails, ctx.configFile) };
  }
  if (warns.length) {
    const guardrailWarns = warns.filter(f => f.category === 'guardrail-edit').length;
    const loopWarns = warns.filter(f => f.category === 'subprocess-loop').length;
    const detailParts: string[] = [];
    if (guardrailWarns) detailParts.push(`${guardrailWarns} unwaived guardrail edit(s) (guardrail_mode=${ctx.config.diff_guard.guardrail_mode})`);
    if (loopWarns) detailParts.push(`${loopWarns} advisory subprocess-in-loop warning(s)`);
    return { id: 'diff-guard', stage: 'preflight', status: 'warn', inputs, code: 'PREGATE_DIFF_GUARD', lines: [...warns.map(formatFindingLine), summary], detail: detailParts.join('; ') || `${warns.length} warning(s)`, fix: buildFixHint(warns, ctx.configFile) };
  }
  return { id: 'diff-guard', stage: 'preflight', status: 'pass', inputs, lines: res.waived.length ? [summary] : undefined, detail: `no test hollowing, lint disables or unwaived guardrail edits across ${ctx.touched.length} touched file(s)${res.waived.length ? ` (${res.waived.length} waived)` : ''}` };
}

export const diffGuardCheck: CheckDef = { id: 'diff-guard', stage: 'preflight', tier: 1, downgradable: true, needsRepoCommands: false, run };
