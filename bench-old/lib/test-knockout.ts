import { spawn } from 'node:child_process';
import { spawnSync } from './spawn-sync';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { killProcessTree } from './process-tree';

export type KnockoutLang = 'ts' | 'js' | 'py';
export type KnockoutStatus = 'KILLED' | 'SURVIVED' | 'TIMEOUT' | 'ERROR';

export interface KnockoutTarget {
  file: string;
  name: string;
  line: number;
  endLine: number;
  exported: boolean;
  language: KnockoutLang;
}

export interface DiffHunk {
  start: number;
  end: number;
}

export interface KnockoutResult extends KnockoutTarget {
  status: KnockoutStatus;
  exitCode: number | null;
  durationMs: number;
  error?: string;
}

export interface KnockoutReport {
  ok: boolean;
  error?: string;
  cmd: string;
  files: string[];
  baseline: { passed: boolean; exitCode: number | null; durationMs: number; outputTail?: string };
  summary: { total: number; killed: number; survived: number; timedOut: number; errors: number; truncated: number };
  results: KnockoutResult[];
}

export interface KnockoutOptions {
  root?: string;
  files?: string[];
  diffBase?: string;
  cmd: string;
  timeoutMs?: number;
  maxFunctions?: number;
  deadlineMs?: number;
}

interface Token { kind: 'ident' | 'punct' | 'string' | 'other'; text: string; start: number; end: number; line: number; endLine: number }
interface TsJsFn extends KnockoutTarget { bodyKind: 'block' | 'expr'; bodyStart: number; bodyEnd?: number }
interface PyFn extends KnockoutTarget { spanStart?: number; insertLine: number; insertCol: number; isInline: boolean; futureLine: number }

const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const JS_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs']);
export const DIFF_PATHSPECS = [...TS_EXTS, ...JS_EXTS, '.py'].map((ext) => `:(icase)*${ext}`);
const GIT_PATHSPEC_ENV = new Set(['GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS']);
const VENV_DIRS = new Set(['.venv', 'venv']);
const CACHE_SKIP = new Set(['.cache', '.vite', '.turbo', '.parcel-cache']);
const SKIP_DIRS = new Set(['.git', '__pycache__', '.pytest_cache', '.mypy_cache', '.tox', '.next', 'coverage']);
const TEST_FILE_RE = /(^|\/)((tests?|spec|__tests__)\/|test_[^/]+\.py$)|_test\.(ts|js|py)$|\.(test|spec)\.[jt]sx?$/;
const REGEX_PREV = new Set(['(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '^', '~', '+', '-', '*', '%', '/', '<', '>', '=>', '&&', '||', '??', '==', '===', '!=', '!==', '<=', '>=', 'return', 'case', 'throw', 'typeof', 'void', 'delete', 'in', 'of', 'new', 'await', 'yield', 'else', 'do']);
const NO_ASI_PREV = new Set(['+', '-', '*', '/', '%', '&&', '||', '??', '?', ':', ',', '.', '?.', '=', '=>', '(', '[', '{', '<', '>', '<=', '>=', '===', '!==', '==', '!=', '&', '|', '^', 'return', 'typeof', 'await', '!']);
const CONT_NEXT = new Set(['.', '?.', '?', ':', '&&', '||', '??', '+', '-', '*', '/', '%', '===', '!==', '==', '!=', '<', '>', '<=', '>=', 'instanceof', 'in']);
const TYPE_BRACE_PREV = new Set([':', '|', '&', '=>', '(', '[', '<', ',']);
const TWO_CHAR = new Set(['=>', '&&', '||', '??', '?.', '==', '!=', '<=', '>=']);
const MAX_TAIL_CHARS = 32_768;

export function detectLanguage(filePath: string): KnockoutLang | null {
  const ext = path.extname(filePath).toLowerCase();
  return TS_EXTS.has(ext) ? 'ts' : JS_EXTS.has(ext) ? 'js' : ext === '.py' ? 'py' : null;
}

function tokenizeTsJs(src: string): Token[] {
  const toks: Token[] = [];
  const tplDepths: number[] = [];
  let i = 0, line = 1, depth = 0;
  const scanTpl = () => {
    const start = i++, startLine = line;
    while (i < src.length) {
      const c = src[i]!;
      if (c === '\\') { if (src[i + 1] === '\n') line++; i += 2; continue; }
      if (c === '\n') { line++; i++; continue; }
      if (c === '`') { toks.push({ kind: 'string', text: '``', start, end: ++i, line: startLine, endLine: line }); return; }
      if (c === '$' && src[i + 1] === '{') {
        i += 2; tplDepths.push(depth++);
        toks.push({ kind: 'string', text: '`${', start, end: i, line: startLine, endLine: line }); return;
      }
      i++;
    }
  };
  while (i < src.length) {
    const c = src[i]!;
    if (c === '\n') { line++; i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { if (src[i] === '\n') line++; i++; }
      i += 2; continue;
    }
    if (c === "'" && toks.length && toks[toks.length - 1]!.kind === 'ident' && toks[toks.length - 1]!.end === i && !REGEX_PREV.has(toks[toks.length - 1]!.text)) {
      i++; continue;
    }
    if (c === '"' || c === "'") {
      const start = i++, startLine = line;
      while (i < src.length && src[i] !== c && src[i] !== '\n') {
        if (src[i] === '\\') { if (src[i + 1] === '\n') line++; i += 2; continue; }
        i++;
      }
      if (i < src.length && src[i] === c) i++;
      toks.push({ kind: 'string', text: src.slice(start, i), start, end: i, line: startLine, endLine: line }); continue;
    }
    if (c === '`') { scanTpl(); continue; }
    const prevTok = toks[toks.length - 1];
    const isJsxCloseTag = prevTok?.text === '<' && prevTok.end === i;
    if (c === '/' && !isJsxCloseTag && (!prevTok || REGEX_PREV.has(prevTok.text))) {
      const start = i++, startLine = line;
      let cls = false;
      while (i < src.length) {
        const ch = src[i]!;
        if (ch === '\\') { i += 2; continue; }
        if (ch === '[') cls = true; else if (ch === ']') cls = false;
        else if (ch === '/' && !cls) { i++; break; } else if (ch === '\n') break;
        i++;
      }
      while (i < src.length && /[a-zA-Z]/.test(src[i]!)) i++;
      toks.push({ kind: 'other', text: src.slice(start, i), start, end: i, line: startLine, endLine: line }); continue;
    }
    if (c === '}') {
      depth = Math.max(0, depth - 1);
      toks.push({ kind: 'punct', text: '}', start: i, end: i + 1, line, endLine: line });
      if (tplDepths.length && tplDepths[tplDepths.length - 1] === depth) { tplDepths.pop(); scanTpl(); continue; }
      i++; continue;
    }
    if (c === '{') { depth++; toks.push({ kind: 'punct', text: '{', start: i, end: ++i, line, endLine: line }); continue; }
    if (/[A-Za-z_$]/.test(c)) {
      const start = i;
      while (i < src.length && /[A-Za-z0-9_$]/.test(src[i]!)) i++;
      toks.push({ kind: 'ident', text: src.slice(start, i), start, end: i, line, endLine: line }); continue;
    }
    const s3 = src.slice(i, i + 3);
    if (s3 === '===' || s3 === '!==' || s3 === '...') { toks.push({ kind: 'punct', text: s3, start: i, end: i + 3, line, endLine: line }); i += 3; continue; }
    const s2 = src.slice(i, i + 2);
    if (TWO_CHAR.has(s2)) { toks.push({ kind: 'punct', text: s2, start: i, end: i + 2, line, endLine: line }); i += 2; continue; }
    toks.push({ kind: 'punct', text: c, start: i, end: ++i, line, endLine: line });
  }
  return toks;
}

function skipBalanced(toks: Token[], i: number, open: string, close: string): number {
  if (toks[i]?.text !== open) return i;
  for (let d = 0; i < toks.length; i++) {
    const t = toks[i]!.text;
    if (t === open || (open === '{' && t === '`${')) d++;
    else if (t === close && --d === 0) return i + 1;
  }
  return i;
}

function skipTypeUntil(toks: Token[], i: number, stop: string): number {
  while (i < toks.length && toks[i]!.text !== stop && toks[i]!.text !== ';') {
    const t = toks[i]!.text;
    if (t === '(') i = skipBalanced(toks, i, '(', ')');
    else if (t === '[') i = skipBalanced(toks, i, '[', ']');
    else if (t === '{') i = skipBalanced(toks, i, '{', '}');
    else if (t === '<') i = skipBalanced(toks, i, '<', '>');
    else i++;
  }
  return i;
}

function findFnBodyBrace(toks: Token[], i: number): number {
  if (toks[i]?.text !== ':') return toks[i]?.text === '{' ? i : -1;
  for (i++; i < toks.length; ) {
    const t = toks[i]!.text;
    if (t === '(') { i = skipBalanced(toks, i, '(', ')'); continue; }
    if (t === '[') { i = skipBalanced(toks, i, '[', ']'); continue; }
    if (t === '<') { i = skipBalanced(toks, i, '<', '>'); continue; }
    if (t === ';') return -1;
    if (t === '{') {
      const prev = toks[i - 1]?.text;
      if (prev && TYPE_BRACE_PREV.has(prev)) { i = skipBalanced(toks, i, '{', '}'); continue; }
      return i;
    }
    i++;
  }
  return -1;
}

function findExprEnd(toks: Token[], startIdx: number): number {
  let dp = 0, db = 0, dc = 0;
  for (let i = startIdx; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.text === '(') dp++; else if (t.text === ')') dp = Math.max(0, dp - 1);
    else if (t.text === '[') db++; else if (t.text === ']') db = Math.max(0, db - 1);
    else if (t.text === '{' || t.text === '`${') dc++; else if (t.text === '}') dc = Math.max(0, dc - 1);
    else if (dp === 0 && db === 0 && dc === 0 && (t.text === ';' || t.text === ',')) {
      return i > startIdx ? toks[i - 1]!.end : t.start;
    }
    const next = toks[i + 1];
    if (dp === 0 && db === 0 && dc === 0 && next && next.line > t.endLine && !NO_ASI_PREV.has(t.text) && !CONT_NEXT.has(next.text)) {
      return t.end;
    }
  }
  return toks[toks.length - 1]!.end;
}

export function extractTsJsFunctions(src: string, file: string, language: 'ts' | 'js'): TsJsFn[] {
  const toks = tokenizeTsJs(src);
  const fns: TsJsFn[] = [];
  let depth = 0;
  const parseFnDecl = (k: number, fallback: string, exported: boolean, declLine?: number): number => {
    const fnLine = declLine ?? toks[k]!.line;
    if (toks[++k]?.text === '*') k++;
    const name = toks[k]?.kind === 'ident' ? toks[k++]!.text : fallback;
    if (toks[k]?.text === '<') k = skipBalanced(toks, k, '<', '>');
    if (!name || toks[k]?.text !== '(') return -1;
    const brace = findFnBodyBrace(toks, skipBalanced(toks, k, '(', ')'));
    if (brace < 0) return -1;
    const after = skipBalanced(toks, brace, '{', '}');
    const endLine = toks[Math.min(toks.length - 1, Math.max(brace, after - 1))]!.endLine;
    fns.push({ file, name, line: fnLine, endLine, exported, language, bodyKind: 'block', bodyStart: toks[brace]!.start });
    return after;
  };
  const parseRhsFn = (p: number, name: string, line: number, exported: boolean): number => {
    if (toks[p]?.text === 'async') p++;
    if (toks[p]?.text === 'function') return parseFnDecl(p, name, exported, line);
    if (toks[p]?.text === '<') p = skipBalanced(toks, p, '<', '>');
    if (toks[p]?.text === '(') {
      p = skipBalanced(toks, p, '(', ')');
      if (toks[p]?.text === ':') p = skipTypeUntil(toks, p + 1, '=>');
    } else if (toks[p]?.kind === 'ident') { p++; } else return -1;
    if (toks[p]?.text !== '=>') return -1;
    if (toks[++p]?.text === '{') {
      const after = skipBalanced(toks, p, '{', '}');
      const endLine = toks[Math.min(toks.length - 1, Math.max(p, after - 1))]!.endLine;
      fns.push({ file, name, line, endLine, exported, language, bodyKind: 'block', bodyStart: toks[p]!.start });
      return after;
    }
    if (p >= toks.length || toks[p]!.text === ';') return -1;
    const bodyEnd = findExprEnd(toks, p);
    let endIdx = p;
    while (endIdx < toks.length && toks[endIdx]!.end <= bodyEnd) endIdx++;
    const endLine = toks[Math.min(toks.length - 1, Math.max(p, endIdx - 1))]!.endLine;
    fns.push({ file, name, line, endLine, exported, language, bodyKind: 'expr', bodyStart: toks[p]!.start, bodyEnd });
    return endIdx;
  };
  for (let i = 0; i < toks.length; ) {
    if (depth > 0) {
      if (toks[i]!.text === '{' || toks[i]!.text === '`${') depth++;
      else if (toks[i]!.text === '}') depth--;
      i++; continue;
    }
    if (toks[i]!.text === 'declare') {
      while (i < toks.length && toks[i]!.text !== ';' && toks[i]!.text !== '{') i++;
      i = toks[i]?.text === '{' ? skipBalanced(toks, i, '{', '}') : i + 1; continue;
    }
    let j = i;
    const declLine = toks[i]!.line;
    const exported = toks[j]?.text === 'export' && (++j, true);
    const isDefault = exported && toks[j]?.text === 'default' && (++j, true);
    let k = toks[j]?.text === 'async' ? j + 1 : j;
    if (toks[k]?.text === 'function') {
      const next = parseFnDecl(k, isDefault ? 'default' : '', exported, declLine);
      if (next >= 0) { i = next; continue; }
    }
    if (isDefault) {
      const next = parseRhsFn(j, 'default', declLine, true);
      if (next >= 0) { i = next; continue; }
    }
    if (!isDefault && (toks[j]?.text === 'const' || toks[j]?.text === 'let' || toks[j]?.text === 'var') && toks[j + 1]?.kind === 'ident') {
      const name = toks[j + 1]!.text;
      let p = j + 2;
      if (toks[p]?.text === ':') p = skipTypeUntil(toks, p + 1, '=');
      if (toks[p]?.text === '=') {
        const next = parseRhsFn(p + 1, name, declLine, exported);
        if (next >= 0) { i = next; continue; }
      }
    }
    if (toks[i]!.text === '{' || toks[i]!.text === '`${') depth++;
    i++;
  }
  return fns;
}

export function applyTsJsKnockout(src: string, fn: TsJsFn): string {
  const guard = `if (__gstack_ko_ready) throw new Error(${JSON.stringify(`__GSTACK_KNOCKOUT__:${fn.name}`)}); `;
  const mutated = fn.bodyKind === 'block'
    ? `${src.slice(0, fn.bodyStart + 1)} ${guard}${src.slice(fn.bodyStart + 1)}`
    : `${src.slice(0, fn.bodyStart)}{ ${guard}return (${src.slice(fn.bodyStart, fn.bodyEnd!)}); }${src.slice(fn.bodyEnd!)}`;
  let at = /^#![^\n]*\r?\n/.exec(mutated)?.[0].length ?? 0;
  at += /^[ \t]*(['"])use strict\1;?[ \t]*\r?\n/.exec(mutated.slice(at))?.[0].length ?? 0;
  return `${mutated.slice(0, at)}var __gstack_ko_ready = false;\n${mutated.slice(at)}\n__gstack_ko_ready = true;\n`;
}

function validateTsJsMutant(file: string, mutated: string): string | null {
  const ext = path.extname(file).toLowerCase();
  const loader = ext === '.tsx' ? 'tsx' : ext === '.jsx' ? 'jsx' : TS_EXTS.has(ext) ? 'ts' : 'js';
  try {
    new Bun.Transpiler({ loader }).transformSync(mutated);
    return null;
  } catch (err) {
    return `invalid_mutant: ${(err as Error).message}`;
  }
}

const PY_AST_SCRIPT = [
  'import ast, json, sys',
  "src = open(sys.argv[1], 'r', encoding='utf-8').read()",
  'lines = src.splitlines()',
  'tree = ast.parse(src)',
  'future_line = 0',
  'for node in tree.body:',
  "    is_doc = isinstance(node, ast.Expr) and isinstance(getattr(node, 'value', None), ast.Constant) and isinstance(node.value.value, str)",
  '    if is_doc and future_line == 0: future_line = node.end_lineno or node.lineno',
  "    elif isinstance(node, ast.ImportFrom) and node.module == '__future__': future_line = node.end_lineno or node.lineno",
  '    else: break',
  'fns = []',
  'for node in tree.body:',
  '    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.body:',
  '        b = node.body',
  "        is_doc = len(b) > 1 and isinstance(b[0], ast.Expr) and isinstance(getattr(b[0], 'value', None), ast.Constant) and isinstance(b[0].value.value, str)",
  '        first = b[1] if is_doc else b[0]',
  "        decs = getattr(first, 'decorator_list', None) or []",
  '        anchor = decs[0] if decs else first',
  '        raw_line = lines[anchor.lineno - 1] if anchor.lineno - 1 < len(lines) else ""',
  "        char_col = (len(raw_line) - len(raw_line.lstrip(' \t'))) if decs else len(raw_line.encode('utf-8')[:anchor.col_offset].decode('utf-8', 'replace'))",
  '        prefix = raw_line[:char_col]',
  "        fn_decs = getattr(node, 'decorator_list', None) or []",
  '        span_start = min([node.lineno] + [d.lineno for d in fn_decs])',
  "        end_line = getattr(node, 'end_lineno', None) or max((getattr(n, 'end_lineno', None) or getattr(n, 'lineno', node.lineno) for n in ast.walk(node)), default=node.lineno)",
  "        fns.append({'name': node.name, 'line': node.lineno, 'endLine': end_line, 'spanStart': span_start, 'exported': not node.name.startswith('_'), 'insertLine': anchor.lineno, 'insertCol': char_col, 'isInline': (not is_doc) and (not decs) and prefix.rstrip().endswith(':'), 'futureLine': future_line})",
  'print(json.dumps(fns))',
].join('\n');

function pythonBin(): string | null {
  for (const bin of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
    const res = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5_000 });
    if (res.status === 0 && /Python 3\./i.test(`${res.stdout || ''}${res.stderr || ''}`)) return bin;
  }
  return null;
}

export function extractPythonFunctions(absFile: string, relFile: string): PyFn[] {
  const py = pythonBin();
  if (!py) throw new Error('python3 not found on PATH for Python AST parsing');
  const res = spawnSync(py, ['-I', '-S', '-c', PY_AST_SCRIPT, absFile], { encoding: 'utf8', timeout: 15_000 });
  if (res.status !== 0) throw new Error(`Python AST parse failed for ${relFile}: ${(res.stderr || res.stdout || '').trim()}`);
  return (JSON.parse(res.stdout) as Array<Omit<PyFn, 'file' | 'language'>>).map((f) => ({ ...f, file: relFile, language: 'py' }));
}

export function applyPythonKnockout(src: string, fn: PyFn): string {
  const lines = src.split(/\r?\n/);
  const raiseStmt = `if __gstack_ko_ready: raise RuntimeError(${JSON.stringify(`__GSTACK_KNOCKOUT__:${fn.name}`)})`;
  const idx = fn.insertLine - 1;
  if (fn.isInline) {
    const orig = lines[idx] ?? '';
    const indent = (orig.match(/^([ \t]*)/)?.[1] ?? '') + '    ';
    lines.splice(idx, 1, orig.slice(0, fn.insertCol).trimEnd(), indent + raiseStmt, indent + orig.slice(fn.insertCol).trimStart());
  } else {
    lines.splice(idx, 0, (lines[idx] ?? '').slice(0, fn.insertCol) + raiseStmt);
  }
  let initIdx = fn.futureLine;
  if (initIdx === 0) while (initIdx < lines.length && (/^#!/.test(lines[initIdx]!) || /^#.*coding[:=]/.test(lines[initIdx]!))) initIdx++;
  lines.splice(initIdx, 0, '__gstack_ko_ready = False');
  lines.push('__gstack_ko_ready = True', '');
  return lines.join('\n');
}

function validatePythonMutant(mutated: string): string | null {
  const py = pythonBin();
  if (!py) return 'python3 not found';
  const res = spawnSync(py, ['-I', '-S', '-c', 'import ast, sys; ast.parse(sys.stdin.read())'], { input: mutated, encoding: 'utf8', timeout: 5_000 });
  return res.status === 0 ? null : `invalid_mutant: ${(res.stderr || res.stdout || '').trim()}`;
}

function isInsideDir(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function linkEntry(target: string, linkPath: string, isDir: boolean): void {
  if (process.platform === 'win32' && !isDir) return;
  try { fs.symlinkSync(target, linkPath, isDir ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file'); } catch { /* skip non-linkable */ }
}

function linkNodeModulesDir(srcNm: string, dstNm: string, realRoot: string, workDir: string): void {
  if (fs.existsSync(dstNm)) return;
  let realSrcNm: string, entries: string[];
  try { realSrcNm = fs.realpathSync(srcNm); entries = fs.readdirSync(srcNm); } catch { return; }
  fs.mkdirSync(dstNm, { recursive: true });
  const linkPkg = (srcEntry: string, dstEntry: string) => {
    let st: fs.Stats;
    try { st = fs.lstatSync(srcEntry); } catch { return; }
    if (st.isSymbolicLink()) {
      try {
        const targetReal = fs.realpathSync(srcEntry);
        if (isInsideDir(realRoot, targetReal) && !isInsideDir(realSrcNm, targetReal)) {
          const remapped = path.join(workDir, path.relative(realRoot, targetReal));
          if (fs.existsSync(remapped)) linkEntry(remapped, dstEntry, true);
          return;
        }
      } catch { return; }
    }
    let isDir = st.isDirectory();
    if (st.isSymbolicLink()) { try { isDir = fs.statSync(srcEntry).isDirectory(); } catch { isDir = false; } }
    linkEntry(srcEntry, dstEntry, isDir);
  };
  for (const entry of entries) {
    if (CACHE_SKIP.has(entry)) continue;
    const srcEntry = path.join(srcNm, entry), dstEntry = path.join(dstNm, entry);
    if (entry.startsWith('@')) {
      try {
        if (fs.lstatSync(srcEntry).isDirectory()) {
          fs.mkdirSync(dstEntry, { recursive: true });
          for (const scoped of fs.readdirSync(srcEntry)) linkPkg(path.join(srcEntry, scoped), path.join(dstEntry, scoped));
          continue;
        }
      } catch { continue; }
    }
    linkPkg(srcEntry, dstEntry);
  }
}

function copyIsolatedWorkspace(root: string, workDir: string, targetFiles: Set<string>): void {
  const targetTop = new Set([...targetFiles].map((f) => f.split('/')[0]));
  const nmPairs: Array<[string, string]> = [];
  const walk = (srcDir: string, dstDir: string, depth: number) => {
    fs.mkdirSync(dstDir, { recursive: true });
    for (const entry of fs.readdirSync(srcDir)) {
      if (SKIP_DIRS.has(entry)) continue;
      const srcPath = path.join(srcDir, entry), dstPath = path.join(dstDir, entry);
      if (path.resolve(srcPath) === workDir) continue;
      let stat: fs.Stats;
      try { stat = fs.lstatSync(srcPath); } catch { continue; }
      if (entry === 'node_modules' && stat.isDirectory()) { nmPairs.push([srcPath, dstPath]); continue; }
      if (depth === 0 && VENV_DIRS.has(entry) && !targetTop.has(entry) && stat.isDirectory()) {
        linkEntry(srcPath, dstPath, true); continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) walk(srcPath, dstPath, depth + 1);
      else if (stat.isFile()) fs.copyFileSync(srcPath, dstPath);
    }
  };
  walk(root, workDir, 0);
  for (const [srcNm, dstNm] of nmPairs) linkNodeModulesDir(srcNm, dstNm, root, workDir);
}

function assertInsideWorkDir(workDir: string, targetPath: string): void {
  const realWork = fs.realpathSync(workDir);
  const parentReal = fs.realpathSync(path.dirname(targetPath));
  if (parentReal !== realWork && !parentReal.startsWith(realWork + path.sep)) {
    throw new Error(`Target parent escapes throwaway workspace: ${targetPath}`);
  }
  if (fs.lstatSync(targetPath).isSymbolicLink()) throw new Error(`Refusing to mutate symlink: ${targetPath}`);
  const realTarget = fs.realpathSync(targetPath);
  if (realTarget !== realWork && !realTarget.startsWith(realWork + path.sep)) {
    throw new Error(`Target escapes throwaway workspace: ${targetPath}`);
  }
}

function safeRestoreFile(workDir: string, targetPath: string, original: string): void {
  const realWork = fs.realpathSync(workDir);
  const parentReal = fs.realpathSync(path.dirname(targetPath));
  if (parentReal !== realWork && !parentReal.startsWith(realWork + path.sep)) return;
  try {
    if (fs.lstatSync(targetPath).isSymbolicLink()) fs.unlinkSync(targetPath);
  } catch { /* file may have been removed */ }
  const safePath = path.join(parentReal, path.basename(targetPath));
  fs.writeFileSync(safePath, original, 'utf8');
}

async function runTestCmd(cmd: string, cwd: string, timeoutMs: number): Promise<{
  passed: boolean; timedOut: boolean; spawnError: string | null; exitCode: number | null; durationMs: number; outputTail: string;
}> {
  const start = Date.now();
  const detached = process.platform !== 'win32';
  return await new Promise((resolve) => {
    let tail = '';
    let timedOut = false;
    let settled = false;
    let spawnError: string | null = null;
    const append = (chunk: Buffer | string) => {
      tail += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (tail.length > MAX_TAIL_CHARS) tail = tail.slice(-MAX_TAIL_CHARS);
    };
    const child = spawn(cmd, { cwd, shell: true, detached, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(fallbackTimer);
      resolve({
        passed: !timedOut && !spawnError && exitCode === 0,
        timedOut, spawnError, exitCode, durationMs: Date.now() - start,
        outputTail: tail.trim().split(/\r?\n/).slice(-12).join('\n'),
      });
    };
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, { detached });
      fallbackTimer = setTimeout(() => finish(null), 2_000);
      fallbackTimer.unref();
    }, timeoutMs);
    timer.unref();
    child.once('error', (err) => { spawnError = err.message; finish(null); });
    child.once('close', (code) => finish(code));
  });
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function unquoteGitPath(raw: string): string {
  const chunks: Buffer[] = [];
  const inner = raw.slice(1, -1);
  for (let i = 0; i < inner.length; ) {
    const bs = inner.indexOf('\\', i);
    if (bs < 0) { chunks.push(Buffer.from(inner.slice(i), 'utf8')); break; }
    if (bs > i) chunks.push(Buffer.from(inner.slice(i, bs), 'utf8'));
    i = bs + 1;
    if (i >= inner.length) break;
    const oct = inner.slice(i, i + 3);
    if (/^[0-7]{3}$/.test(oct)) { chunks.push(Buffer.from([parseInt(oct, 8)])); i += 3; continue; }
    const next = inner[i++]!;
    const esc: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
    chunks.push(next in esc ? Buffer.from([esc[next]!]) : Buffer.from(next, 'utf8'));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseDiffDestPath(line: string): string | null {
  let raw = line.slice(4);
  if (raw.endsWith('\t')) raw = raw.slice(0, -1);
  if (raw === '/dev/null') return null;
  if (raw.startsWith('"') && raw.endsWith('"')) raw = unquoteGitPath(raw);
  return raw.startsWith('b/') ? raw.slice(2).replace(/\\/g, '/') : null;
}

export function parseUnifiedDiffHunks(diffText: string): Map<string, DiffHunk[]> {
  const hunksByFile = new Map<string, DiffHunk[]>();
  let currentFile: string | null = null;
  let inHeader = true;
  let remOld = 0, remNew = 0;
  for (const rawLine of diffText.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (remOld > 0 || remNew > 0) {
      if (line.startsWith('-')) { remOld = Math.max(0, remOld - 1); continue; }
      if (line.startsWith('+')) { remNew = Math.max(0, remNew - 1); continue; }
      if (line.startsWith(' ')) { remOld = Math.max(0, remOld - 1); remNew = Math.max(0, remNew - 1); continue; }
      if (line.startsWith('\\')) continue;
      remOld = 0; remNew = 0;
    }
    if (line.startsWith('diff --git ') || line.startsWith('--- ')) { currentFile = null; inHeader = true; continue; }
    if (inHeader && line.startsWith('+++ ')) { currentFile = parseDiffDestPath(line); continue; }
    const m = HUNK_HEADER_RE.exec(line);
    if (m) {
      inHeader = false;
      remOld = m[2] === undefined ? 1 : Number(m[2]);
      remNew = m[4] === undefined ? 1 : Number(m[4]);
      if (currentFile) {
        const newStart = Number(m[3]);
        const hunk: DiffHunk = remNew === 0
          ? { start: Math.max(1, newStart), end: newStart + 1 }
          : { start: newStart, end: newStart + remNew - 1 };
        const list = hunksByFile.get(currentFile);
        if (list) list.push(hunk);
        else hunksByFile.set(currentFile, [hunk]);
      }
    }
  }
  return hunksByFile;
}

export function resolveDiffHunks(root: string, diffBase: string): Map<string, DiffHunk[]> {
  if (diffBase.startsWith('-')) throw new Error(`Invalid --diff ref (must not start with '-'): ${diffBase}`);
  const gitEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!GIT_PATHSPEC_ENV.has(k.toUpperCase())) gitEnv[k] = v;
  }
  const res = spawnSync(
    'git',
    ['-c', 'core.quotepath=false', 'diff', '-U0', '--text', '--no-textconv', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '--relative', '--diff-filter=ACMR', '--end-of-options', diffBase, '--', ...DIFF_PATHSPECS],
    { cwd: root, encoding: 'utf8', timeout: 15_000, maxBuffer: 64 * 1024 * 1024, env: gitEnv },
  );
  if (res.status !== 0) throw new Error(`git diff failed for base "${diffBase}": ${(res.stderr || res.error?.message || '').trim()}`);
  const filtered = new Map<string, DiffHunk[]>();
  for (const [file, hunks] of parseUnifiedDiffHunks(res.stdout)) {
    if (file && detectLanguage(file) !== null && !TEST_FILE_RE.test(file) && fs.existsSync(path.join(root, file))) {
      filtered.set(file, hunks);
    }
  }
  return filtered;
}

export function resolveDiffFiles(root: string, diffBase: string): string[] {
  if (diffBase.startsWith('-')) throw new Error(`Invalid --diff ref (must not start with '-'): ${diffBase}`);
  const res = spawnSync('git', ['diff', '--name-only', '-z', '--relative', '--diff-filter=ACMR', '--end-of-options', diffBase, '--'], { cwd: root, encoding: 'utf8', timeout: 15_000, maxBuffer: 64 * 1024 * 1024 });
  if (res.status !== 0) throw new Error(`git diff failed for base "${diffBase}": ${(res.stderr || res.error?.message || '').trim()}`);
  return res.stdout.split('\0').map((f) => f.trim().replace(/\\/g, '/'))
    .filter((f) => f && detectLanguage(f) !== null && !TEST_FILE_RE.test(f) && fs.existsSync(path.join(root, f)));
}

function fnIntersectsHunks(startLine: number, endLine: number, hunks: DiffHunk[]): boolean {
  return hunks.some((h) => startLine <= h.end && h.start <= endLine);
}

export async function runKnockout(opts: KnockoutOptions): Promise<KnockoutReport> {
  const root = fs.realpathSync(path.resolve(opts.root ?? process.cwd()));
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const maxFunctions = opts.maxFunctions ?? 40;
  const deadlineAt = opts.deadlineMs && opts.deadlineMs > 0 ? Date.now() + opts.deadlineMs : 0;
  const normalizeFile = (f: string): string => {
    const abs = path.resolve(root, f);
    if (!fs.existsSync(abs)) throw new Error(`File not found: ${f}`);
    const real = fs.realpathSync(abs);
    if (real !== root && !real.startsWith(root + path.sep)) throw new Error(`File outside root: ${f}`);
    const rel = path.relative(root, real).replace(/\\/g, '/');
    if (detectLanguage(rel) === null) throw new Error(`Unsupported language for knockout: ${rel}`);
    return rel;
  };
  const explicitFiles = new Set((opts.files ?? []).map(normalizeFile));
  const diffHunks = new Map<string, DiffHunk[]>();
  if (opts.diffBase) {
    for (const [f, hunks] of resolveDiffHunks(root, opts.diffBase)) {
      const rel = normalizeFile(f);
      const existing = diffHunks.get(rel);
      if (existing) existing.push(...hunks);
      else diffHunks.set(rel, [...hunks]);
    }
  }
  const relFiles = [...new Set([...explicitFiles, ...diffHunks.keys()])];
  if (relFiles.length === 0) {
    if (!opts.diffBase) throw new Error('No target TS/JS/Python source files resolved');
    return { ok: true, cmd: opts.cmd, files: [], baseline: { passed: true, exitCode: 0, durationMs: 0 }, summary: { total: 0, killed: 0, survived: 0, timedOut: 0, errors: 0, truncated: 0 }, results: [] };
  }
  const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-knockout-')));
  try {
    copyIsolatedWorkspace(root, workDir, new Set(relFiles));
    const baseRun = await runTestCmd(opts.cmd, workDir, timeoutMs);
    if (!baseRun.passed) {
      return {
        ok: false, error: 'baseline_failed', cmd: opts.cmd, files: relFiles,
        baseline: { passed: false, exitCode: baseRun.exitCode, durationMs: baseRun.durationMs, outputTail: baseRun.outputTail },
        summary: { total: 0, killed: 0, survived: 0, timedOut: 0, errors: 0, truncated: 0 }, results: [],
      };
    }
    const targets: Array<{ kind: 'tsjs'; fn: TsJsFn } | { kind: 'py'; fn: PyFn }> = [];
    for (const rel of relFiles) {
      const workFile = path.join(workDir, rel);
      const lang = detectLanguage(rel)!;
      const hunks = explicitFiles.has(rel) ? null : (diffHunks.get(rel) ?? []);
      if (lang === 'py') {
        for (const fn of extractPythonFunctions(workFile, rel)) {
          if (!hunks || fnIntersectsHunks(fn.spanStart ?? fn.line, fn.endLine, hunks)) targets.push({ kind: 'py', fn });
        }
      } else {
        for (const fn of extractTsJsFunctions(fs.readFileSync(workFile, 'utf8'), rel, lang)) {
          if (!hunks || fnIntersectsHunks(fn.line, fn.endLine, hunks)) targets.push({ kind: 'tsjs', fn });
        }
      }
    }
    const selected = targets.slice(0, maxFunctions);
    let truncated = Math.max(0, targets.length - selected.length);
    const results: KnockoutResult[] = [];
    for (let idx = 0; idx < selected.length; idx++) {
      if (deadlineAt > 0 && Date.now() >= deadlineAt) { truncated += selected.length - idx; break; }
      const item = selected[idx]!;
      const workFile = path.join(workDir, item.fn.file);
      assertInsideWorkDir(workDir, workFile);
      const original = fs.readFileSync(workFile, 'utf8');
      const mutated = item.kind === 'py' ? applyPythonKnockout(original, item.fn) : applyTsJsKnockout(original, item.fn);
      const syntaxErr = item.kind === 'py' ? validatePythonMutant(mutated) : validateTsJsMutant(item.fn.file, mutated);
      if (syntaxErr) {
        results.push({ file: item.fn.file, name: item.fn.name, line: item.fn.line, endLine: item.fn.endLine, exported: item.fn.exported, language: item.fn.language, status: 'ERROR', exitCode: null, durationMs: 0, error: syntaxErr });
        continue;
      }
      try {
        fs.writeFileSync(workFile, mutated, 'utf8');
        const remaining = deadlineAt > 0 ? Math.max(100, Math.min(timeoutMs, deadlineAt - Date.now())) : timeoutMs;
        const run = await runTestCmd(opts.cmd, workDir, remaining);
        const status: KnockoutStatus = run.timedOut ? 'TIMEOUT' : run.spawnError ? 'ERROR' : run.passed ? 'SURVIVED' : 'KILLED';
        results.push({ file: item.fn.file, name: item.fn.name, line: item.fn.line, endLine: item.fn.endLine, exported: item.fn.exported, language: item.fn.language, status, exitCode: run.exitCode, durationMs: run.durationMs, ...(run.spawnError ? { error: run.spawnError } : {}) });
      } finally {
        safeRestoreFile(workDir, workFile, original);
      }
    }
    const killed = results.filter((r) => r.status === 'KILLED').length;
    const survived = results.filter((r) => r.status === 'SURVIVED').length;
    const timedOut = results.filter((r) => r.status === 'TIMEOUT').length;
    const errors = results.filter((r) => r.status === 'ERROR').length;
    return { ok: true, cmd: opts.cmd, files: relFiles, baseline: { passed: true, exitCode: baseRun.exitCode, durationMs: baseRun.durationMs }, summary: { total: results.length, killed, survived, timedOut, errors, truncated }, results };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

export function formatKnockoutSummary(report: KnockoutReport): string {
  if (!report.baseline.passed) return `BASELINE_FAILED exit=${report.baseline.exitCode} (${report.baseline.durationMs}ms)\n${report.baseline.outputTail ?? ''}`.trim();
  const out = report.results.map((r) => `${r.status.padEnd(8)} ${r.file}:${r.line} ${r.name} (${r.durationMs}ms)${r.error ? ` [${r.error}]` : ''}`);
  out.push(`KNOCKOUT_SUMMARY: total=${report.summary.total} killed=${report.summary.killed} survived=${report.summary.survived} timeout=${report.summary.timedOut} errors=${report.summary.errors} truncated=${report.summary.truncated}`);
  return out.join('\n');
}

const USAGE = [
  'gstack-test-knockout — zero-LLM function knock-out pre-filter',
  '',
  'Usage:',
  '  gstack-test-knockout --file <path> [--file <path>...] --cmd "<test-cmd>" [options]',
  '  gstack-test-knockout --diff <base-ref> --cmd "<test-cmd>" [options]',
  '',
  'Options:',
  '  --file <path>          Source file to knock out (TS/JS/Python; repeatable)',
  '  --diff, --diff-base <ref>  Discover non-test TS/JS/Python functions intersecting diff hunks vs <ref>',
  '  --cmd <command>        Test command to run against each knocked-out function',
  '  --root <dir>           Project root (default: current working directory)',
  '  --timeout <ms>         Per-run subprocess timeout in ms (default: 30000)',
  '  --deadline <ms>        Overall wall-clock budget in ms (0 = unlimited)',
  '  --max-functions <n>    Maximum functions to knock out (default: 40)',
  '  --json                 Output machine-readable JSON',
  '  --strict               Exit 1 if any knocked-out function SURVIVED',
  '  -h, --help             Show this help',
].join('\n');

export async function testKnockoutMain(argv: string[]): Promise<number> {
  const files: string[] = [];
  let diffBase: string | undefined, cmd = '', root: string | undefined;
  let timeoutMs = 30_000, maxFunctions = 40, deadlineMs = 0, jsonOut = false, strict = false;
  const needVal = (flag: string, idx: number): string => { const v = argv[idx]; if (v === undefined) throw new Error(`Missing value for ${flag}`); return v; };
  try {
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i]!;
      if (a === '-h' || a === '--help') { process.stdout.write(USAGE + '\n'); return 0; }
      if (a === '--file') { files.push(needVal(a, ++i)); continue; }
      if (a === '--diff' || a === '--diff-base') { diffBase = needVal(a, ++i); continue; }
      if (a === '--cmd') { cmd = needVal(a, ++i); continue; }
      if (a === '--root') { root = needVal(a, ++i); continue; }
      if (a === '--timeout') { timeoutMs = Number(needVal(a, ++i)); if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('--timeout must be a positive number'); continue; }
      if (a === '--deadline') { deadlineMs = Number(needVal(a, ++i)); if (!Number.isFinite(deadlineMs) || deadlineMs < 0) throw new Error('--deadline must be a non-negative number'); continue; }
      if (a === '--max-functions') { maxFunctions = Number(needVal(a, ++i)); if (!Number.isInteger(maxFunctions) || maxFunctions <= 0) throw new Error('--max-functions must be a positive integer'); continue; }
      if (a === '--json') { jsonOut = true; continue; }
      if (a === '--strict') { strict = true; continue; }
      throw new Error(`Unknown argument: ${a}`);
    }
    if (!cmd.trim()) throw new Error('Missing required --cmd "<test-cmd>"');
    if (files.length === 0 && !diffBase) throw new Error('Pass at least one --file <path> or --diff <ref>');
  } catch (err) { process.stderr.write(`gstack-test-knockout: ${(err as Error).message}\n`); return 2; }
  try {
    const report = await runKnockout({ root, files, diffBase, cmd, timeoutMs, maxFunctions, deadlineMs });
    process.stdout.write((jsonOut ? JSON.stringify(report, null, 2) : formatKnockoutSummary(report)) + '\n');
    if (!report.baseline.passed) return 1;
    return strict && report.summary.survived > 0 ? 1 : 0;
  } catch (err) { process.stderr.write(`gstack-test-knockout: ${(err as Error).message}\n`); return 2; }
}
