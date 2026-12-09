import { parse as babelParse, type ParserPlugin } from '@babel/parser';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CanonicalFinding } from './review-precision';
import { spawnSync } from './spawn-sync';
import { resolveStateRoot, type StateRootEnv } from './state-root';

export const DISMISSAL_SCHEMA_VERSION = 2;
export const DEFAULT_DISMISSAL_TTL_DAYS = 90;
export const MAX_DISMISSAL_TTL_DAYS = 365;

export type DismissalRefusalReason =
  | 'invalid_record' | 'expired' | 'unsupported_language' | 'source_unavailable'
  | 'invalid_anchor_line' | 'ast_parse_failed' | 'no_enclosing_symbol'
  | 'symbol_name_mismatch' | 'symbol_body_changed' | 'anchor_quote_changed'
  | 'caller_modified' | 'anonymous_symbol_with_diff' | 'diff_unavailable';

export interface DismissalRecord {
  schema_version: 2; id: string; file_path: string; enclosing_symbol_name: string;
  enclosing_symbol_body_sha256: string; anchor_line_quote_sha256: string;
  anchor_line?: number; symbol_relative_line?: number; created_at_commit?: string;
  created_at: string; expires_after_days: number; reason?: string;
}
export interface EnclosingSymbol { name: string; startLine: number; endLine: number; bodySha256: string; anonymous: boolean }
export interface SuppressedFinding { finding: CanonicalFinding; dismissal_id: string; reason?: string; matched_symbol: string; line_shift_delta: number }
export interface StaleInvalidation { finding_path: string; finding_line: number; dismissal_id?: string; reason: DismissalRefusalReason; detail: string }
export interface DismissalMemoryOptions {
  repoRoot?: string; readFile?: (relativePath: string) => string | null;
  dismissals?: DismissalRecord[]; dismissalPath?: string;
  diffBase?: string; diffText?: string; now?: Date | string | number; pythonBin?: string;
}
export interface DismissalFilterInput { acceptedBlockers: CanonicalFinding[]; needsEvidence: CanonicalFinding[]; nonBlocking: CanonicalFinding[] }
export interface DismissalFilterOutcome extends DismissalFilterInput { suppressed: SuppressedFinding[]; stale_invalidations: StaleInvalidation[] }
export interface CreateDismissalInput {
  repoRoot?: string; readFile?: (relativePath: string) => string | null;
  filePath: string; line: number; reason?: string; expiresAfterDays?: number;
  now?: Date | string | number; id?: string; pythonBin?: string;
}

interface AstNode { type: string; start?: number | null; end?: number | null; loc?: { start: { line: number }; end: { line: number } } | null; [key: string]: unknown }
interface DiffHunkLine { filePath: string; newLine: number | null; kind: '+' | '-' | ' '; text: string }
type DiffState = { ok: true; lines: DiffHunkLine[]; hasModifications: boolean; deletedFiles: Set<string>; topLevel?: string; baseSha?: string; repoPrefix?: string } | { ok: false; detail: string };
interface CachedFileInfo { source: string; lines: string[]; symbols: ReturnType<typeof indexFileSymbols> }
interface EvalContext {
  byFile: Map<string, DismissalRecord[]>; nowMs: number | null; repoRoot: string;
  getBaseDiff: () => DiffState | null; commitDiffCache: Map<string, DiffState>;
  getFileInfo: (filePath: string) => CachedFileInfo | null;
  suppressed: SuppressedFinding[]; stale: StaleInvalidation[];
}

const MS_PER_DAY = 86_400_000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const GIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const SAFE_RELATIVE_PATH_RE = /^(?![\\/])(?![A-Za-z]:)[^\x00\r\n]+$/;
const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const ISO_8601_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const JSTS_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const TSX_EXT_RE = /\.tsx$/i;
const TS_EXT_RE = /\.(?:[cm]?ts)$/i;
const PY_EXT_RE = /\.py$/i;
const MAX_UNTRACKED_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_UNTRACKED_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_UNTRACKED_LINES = 200_000;
const PYTHON_TIMEOUT_MS = 5_000;
const UNWRAP_TYPES = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSTypeAssertion', 'ParenthesizedExpression', 'AwaitExpression']);
const FACTORY_TYPES = new Set(['CallExpression', 'OptionalCallExpression', 'NewExpression', 'TaggedTemplateExpression']);
const RESERVED_ALIAS = new Set(['return', 'if', 'else', 'for', 'while', 'const', 'let', 'var', 'function', 'class', 'import', 'export', 'from', 'as', 'default', 'type', 'interface', 'def', 'async', 'await', 'new', 'throw', 'yield', 'typeof', 'void', 'true', 'false', 'null', 'undefined']);

const PYTHON_AST_SCRIPT = `import ast, json, sys
try: tree = ast.parse(sys.stdin.read())
except SyntaxError as e: sys.stderr.write(str(e)); sys.exit(1)
def hl(n): return isinstance(n, ast.Lambda) or (not isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and any(hl(c) for c in ast.iter_child_nodes(n)))
def dl(n):
 d = getattr(n, "decorator_list", None) or []
 return [min(x.lineno for x in d), max(getattr(x, "end_lineno", x.lineno) or x.lineno for x in d)] if d else None
out = []
def walk(stmts, p=None, cd=None):
 for n in stmts:
  if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
   d = getattr(n, "decorator_list", None) or []
   s, e = min([n.lineno] + [x.lineno for x in d]), getattr(n, "end_lineno", None)
   if e is None: sys.exit(1)
   out.append({"name": f"{p}.{n.name}" if p else n.name, "startLine": s, "endLine": e, "anonymous": False, "classDecLines": cd})
  elif isinstance(n, ast.ClassDef): walk(n.body, f"{p}.{n.name}" if p else n.name, dl(n))
  elif isinstance(n, (ast.Assign, ast.AnnAssign)) and n.value is not None and hl(n.value):
   t = n.target if isinstance(n, ast.AnnAssign) else (n.targets[0] if len(n.targets) == 1 else None)
   if isinstance(t, ast.Name) and getattr(n, "end_lineno", None) is not None: out.append({"name": f"{p}.{t.id}" if p else t.id, "startLine": n.lineno, "endLine": n.end_lineno, "anonymous": False, "classDecLines": cd})
  elif isinstance(n, ast.Expr) and isinstance(n.value, ast.Call) and hl(n.value) and getattr(n, "end_lineno", None) is not None:
   c = ast.unparse(n.value.func) if hasattr(ast, "unparse") else "call"
   out.append({"name": f"{p}.{c}<anonymous>" if p else f"{c}<anonymous>", "startLine": n.lineno, "endLine": n.end_lineno, "anonymous": True, "classDecLines": cd})
walk(tree.body); sys.stdout.write(json.dumps({"symbols": out}))`;

export const sha256Hex = (text: string): string => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
export const normalizeLineEndings = (text: string): string => text.replace(/\r\n?/g, '\n');
export const normalizeAnchorLine = (line: string): string => line.replace(/\r$/, '').trim().replace(/[ \t]+/g, ' ');
export const hashAnchorLineQuote = (line: string): string | null => { const n = normalizeAnchorLine(line); return n ? sha256Hex(n) : null; };
const escapeRe = (s: string): string => s.replace(/[.*+?^$()|[\]\\]/g, '\\$&');

function runGit(cwd: string, args: string[], timeout = 15_000, maxBuffer = 16 * 1024 * 1024): string | null {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', timeout, maxBuffer });
  return !res.error && res.status === 0 ? res.stdout : null;
}

export function normalizeDismissalPath(raw: string): string | null {
  const cleaned = raw.trim().replace(/^\.\//, '').replace(/\\/g, '/');
  if (!cleaned || !SAFE_RELATIVE_PATH_RE.test(cleaned)) return null;
  return cleaned.split('/').some((p) => p === '' || p === '.' || p === '..' || p === '.git') ? null : cleaned;
}

export function parseStrictIso8601Ms(raw: string): number | null {
  const m = ISO_8601_RE.exec(raw.trim());
  if (!m) return null;
  const [y, mo, d, h, mi, s] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])];
  const [tzh, tzm] = [m[8] ? Number(m[8]) : 0, m[9] ? Number(m[9]) : 0];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59 || tzh > 23 || tzm > 59) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : null;
}

const resolveNowMs = (now?: Date | string | number): number | null =>
  now === undefined ? Date.now()
    : now instanceof Date ? (Number.isFinite(now.getTime()) ? now.getTime() : null)
    : typeof now === 'number' ? (Number.isFinite(now) ? now : null)
    : typeof now === 'string' ? parseStrictIso8601Ms(now) : null;

export function extractCallerCheckIdentifiers(symbolName: string): string[] {
  const trimmed = symbolName.trim();
  if (!trimmed || trimmed.includes('<') || trimmed.includes('(') || trimmed.includes(' ')) return [];
  const parts = trimmed.split('.').filter(Boolean);
  if (parts.length === 0) return [];
  const leaf = parts[parts.length - 1]!.replace(/^(?:get|set):/, '').replace(/^#/, '');
  if (leaf === 'constructor' || leaf === '__init__') {
    const cls = parts.length >= 2 ? parts[parts.length - 2]! : '';
    const out = IDENT_RE.test(cls) ? [cls] : [];
    if (leaf === '__init__' && !out.includes('__init__')) out.push('__init__');
    return out;
  }
  return IDENT_RE.test(leaf) ? [leaf] : [];
}

export const isAnonymousSymbolName = (name: string): boolean => extractCallerCheckIdentifiers(name).length === 0;

function defaultSafeRepoReader(repoRoot: string): (relativePath: string) => string | null {
  const root = safeRealpath(path.resolve(repoRoot));
  return (relativePath: string): string | null => {
    const normalized = normalizeDismissalPath(relativePath);
    if (!normalized) return null;
    const resolved = path.resolve(root, normalized);
    if (!resolved.startsWith(root + path.sep)) return null;
    try { const real = fs.realpathSync(resolved); return real.startsWith(root + path.sep) ? fs.readFileSync(real, 'utf8') : null; } catch { return null; }
  };
}

function parseJsTsAst(filePath: string, source: string): AstNode | null {
  const base: ParserPlugin[] = TSX_EXT_RE.test(filePath) ? ['typescript', 'jsx'] : TS_EXT_RE.test(filePath) ? ['typescript'] : ['jsx'];
  for (const plugins of [[...base, 'decorators-legacy'], [...base, 'decorators', 'decoratorAutoAccessors']] as ParserPlugin[][]) {
    try { return babelParse(source, { sourceType: 'unambiguous', allowAwaitOutsideFunction: true, allowUndeclaredExports: true, errorRecovery: false, plugins }).program as unknown as AstNode; } catch { /* retry */ }
  }
  return null;
}

function unwrapExpr(node: AstNode | null | undefined): AstNode | null {
  let cur = node ?? null;
  while (cur && UNWRAP_TYPES.has(cur.type)) cur = (cur.expression as AstNode | undefined) ?? null;
  return cur;
}

const isDirectCallable = (node: AstNode | null): boolean => !!node && (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression');
const isFactoryCall = (node: AstNode | null): boolean => !!node && FACTORY_TYPES.has(node.type) && containsCallableInExpr(node);
const joinPrefix = (prefix: string | null, name: string): string => (prefix ? `${prefix}.${name}` : name);
const memberSuffix = (key: string | null, kind: unknown): string => kind === 'constructor' ? 'constructor' : key ? (kind === 'get' || kind === 'set' ? `${kind}:${key}` : key) : '<computed>';
const nodeIdName = (node: AstNode | undefined): string | null => typeof (node?.id as AstNode | undefined)?.name === 'string' ? String((node!.id as AstNode).name) : null;

function containsCallableInExpr(node: unknown, depth = 0): boolean {
  if (!node || typeof node !== 'object' || depth > 24) return false;
  if (Array.isArray(node)) return node.some((item) => containsCallableInExpr(item, depth + 1));
  const ast = node as AstNode;
  if (ast.type === 'ArrowFunctionExpression' || ast.type === 'FunctionExpression' || ast.type === 'ObjectMethod') return true;
  if (ast.type === 'ClassDeclaration' || ast.type === 'ClassExpression' || ast.type === 'FunctionDeclaration') return false;
  return Object.entries(ast).some(([k, v]) => k !== 'loc' && k !== 'start' && k !== 'end' && !k.endsWith('Comments') && v && typeof v === 'object' && containsCallableInExpr(v, depth + 1));
}

function nodeKeyName(key: AstNode | null | undefined, computed: boolean): string | null {
  if (!key || computed) return null;
  if (key.type === 'Identifier' && typeof key.name === 'string') return key.name;
  if (key.type === 'PrivateName') { const n = nodeIdName(key); return n ? `#${n}` : null; }
  if (key.type === 'StringLiteral' && typeof key.value === 'string') return key.value;
  return key.type === 'NumericLiteral' && typeof key.value === 'number' ? String(key.value) : null;
}

function exprChainLabel(node: AstNode | null | undefined): string | null {
  if (!node) return null;
  if (node.type === 'Identifier' && typeof node.name === 'string') return node.name;
  if (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') {
    const obj = exprChainLabel(node.object as AstNode | undefined);
    const prop = nodeKeyName(node.property as AstNode | undefined, Boolean(node.computed));
    return obj && prop ? `${obj}.${prop}` : prop ?? obj;
  }
  return node.type === 'CallExpression' || node.type === 'OptionalCallExpression' ? exprChainLabel(node.callee as AstNode | undefined) : null;
}

function decoratorsSlice(source: string, ...nodes: Array<AstNode | undefined>): string | undefined {
  const parts: string[] = [];
  for (const n of nodes) for (const d of Array.isArray(n?.decorators) ? (n.decorators as AstNode[]) : []) if (typeof d.start === 'number' && typeof d.end === 'number') parts.push(source.slice(d.start, d.end));
  return parts.length > 0 ? parts.join('\n') : undefined;
}

function pushSpanSymbol(out: EnclosingSymbol[], source: string, node: AstNode, name: string, anonymous: boolean, extraPrefix?: string): void {
  if (typeof node.start !== 'number' || typeof node.end !== 'number' || !node.loc) return;
  let start = node.start, startLine = node.loc.start.line;
  for (const d of Array.isArray(node.decorators) ? (node.decorators as AstNode[]) : []) {
    if (typeof d.start === 'number' && d.start < start) start = d.start;
    if (d.loc && d.loc.start.line < startLine) startLine = d.loc.start.line;
  }
  const raw = normalizeLineEndings(source.slice(start, node.end));
  out.push({ name, startLine, endLine: node.loc.end.line, bodySha256: sha256Hex(extraPrefix ? `${normalizeLineEndings(extraPrefix)}\n${raw}` : raw), anonymous });
}

function indexClassBody(out: EnclosingSymbol[], source: string, cls: AstNode, fallback: string | null, prefix: string | null, exportNode?: AstNode): void {
  const className = joinPrefix(prefix, nodeIdName(cls) ?? fallback ?? '<anonymous-class>');
  const clsDec = decoratorsSlice(source, exportNode, cls);
  const body = (cls.body as AstNode | undefined)?.body;
  if (!Array.isArray(body)) return;
  for (const m of body as AstNode[]) {
    if (m.type === 'ClassMethod' || m.type === 'ClassPrivateMethod') {
      const key = nodeKeyName(m.key as AstNode | undefined, Boolean(m.computed));
      pushSpanSymbol(out, source, m, `${className}.${memberSuffix(key, m.kind)}`, !key && m.kind !== 'constructor', clsDec);
    } else if (m.type === 'ClassProperty' || m.type === 'ClassPrivateProperty' || m.type === 'ClassAccessorProperty') {
      const key = nodeKeyName(m.key as AstNode | undefined, Boolean(m.computed));
      const val = unwrapExpr(m.value as AstNode | undefined);
      if (isDirectCallable(val) || isFactoryCall(val)) pushSpanSymbol(out, source, m, `${className}.${key ?? '<computed>'}`, !key, clsDec);
      else if (val?.type === 'ObjectExpression') indexObjectExpr(out, source, val, key ? `${className}.${key}` : className, clsDec);
    } else if (m.type === 'StaticBlock') pushSpanSymbol(out, source, m, `${className}.<static>`, true, clsDec);
  }
}

function indexObjectExpr(out: EnclosingSymbol[], source: string, obj: AstNode, prefix: string | null, extraPrefix?: string): void {
  if (!Array.isArray(obj.properties)) return;
  for (const prop of obj.properties as AstNode[]) {
    const key = nodeKeyName(prop.key as AstNode | undefined, Boolean(prop.computed));
    if (prop.type === 'ObjectMethod') pushSpanSymbol(out, source, prop, joinPrefix(prefix, memberSuffix(key, prop.kind)), !key, extraPrefix);
    else if (prop.type === 'ObjectProperty') {
      const val = unwrapExpr(prop.value as AstNode | undefined);
      if (!val) continue;
      const name = joinPrefix(prefix, key ?? '<computed>');
      if (isDirectCallable(val) || isFactoryCall(val)) pushSpanSymbol(out, source, prop, name, !key, extraPrefix);
      else if (val.type === 'ObjectExpression') indexObjectExpr(out, source, val, name, extraPrefix);
      else if (val.type === 'ClassExpression') indexClassBody(out, source, val, key, prefix);
    }
  }
}

function callbackCallLabel(call: AstNode, prefix: string | null): { name: string; anonymous: boolean } {
  const args = Array.isArray(call.arguments) ? (call.arguments as AstNode[]) : [];
  const named = args.map((a) => unwrapExpr(a)).filter((u): u is AstNode => u?.type === 'FunctionExpression' && Boolean(nodeIdName(u)) && IDENT_RE.test(nodeIdName(u)!));
  if (named.length === 1) return { name: joinPrefix(prefix, nodeIdName(named[0])!), anonymous: false };
  const callee = exprChainLabel(call.callee as AstNode | undefined) ?? 'call';
  const lit = args[0]?.type === 'StringLiteral' && typeof args[0].value === 'string' ? args[0].value : null;
  return { name: joinPrefix(prefix, lit ? `${callee}(${JSON.stringify(lit)})<anonymous>` : `${callee}<anonymous>`), anonymous: true };
}

function indexCallbackCall(out: EnclosingSymbol[], source: string, call: AstNode, prefix: string | null): void {
  const callee = call.callee as AstNode | undefined;
  const hasCb = Array.isArray(call.arguments) && (call.arguments as AstNode[]).some((a) => containsCallableInExpr(a));
  const innerObj = callee && (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') ? unwrapExpr(callee.object as AstNode | undefined) : null;
  if (innerObj && isFactoryCall(innerObj)) {
    indexCallbackCall(out, source, innerObj, prefix);
    if (hasCb && typeof call.end === 'number' && call.loc) {
      const prop = callee!.property as AstNode | undefined;
      const start = typeof prop?.start === 'number' ? prop.start : call.start;
      if (typeof start === 'number') {
        const { name, anonymous } = callbackCallLabel(call, prefix);
        out.push({ name, startLine: prop?.loc?.start.line ?? call.loc.start.line, endLine: call.loc.end.line, bodySha256: sha256Hex(normalizeLineEndings(source.slice(start, call.end))), anonymous });
      }
    }
    return;
  }
  if (!hasCb) return;
  const { name, anonymous } = callbackCallLabel(call, prefix);
  pushSpanSymbol(out, source, call, name, anonymous);
}

function indexVariableDeclaration(out: EnclosingSymbol[], source: string, decl: AstNode, wrapNode: AstNode, prefix: string | null): void {
  const decls = Array.isArray(decl.declarations) ? (decl.declarations as AstNode[]) : [];
  for (const item of decls) {
    const id = item.id as AstNode | undefined;
    const varName = id?.type === 'Identifier' && typeof id.name === 'string' ? id.name : null;
    const init = unwrapExpr(item.init as AstNode | undefined);
    if (!init) continue;
    if (isDirectCallable(init) || isFactoryCall(init)) {
      const fnId = init.type === 'FunctionExpression' ? nodeIdName(init) : null;
      pushSpanSymbol(out, source, decls.length === 1 ? wrapNode : item, joinPrefix(prefix, varName ?? fnId ?? '<anonymous>'), !varName && !fnId);
    } else if (init.type === 'ClassExpression') indexClassBody(out, source, init, varName, prefix);
    else if (init.type === 'ObjectExpression') indexObjectExpr(out, source, init, varName ? joinPrefix(prefix, varName) : prefix);
  }
}

function indexTsModule(out: EnclosingSymbol[], source: string, mod: AstNode, prefix: string | null): void {
  const next = nodeIdName(mod) ? joinPrefix(prefix, nodeIdName(mod)!) : prefix;
  const body = mod.body as AstNode | undefined;
  if (body?.type === 'TSModuleBlock' && Array.isArray(body.body)) indexStatementList(out, source, body.body as AstNode[], next);
  else if (body?.type === 'TSModuleDeclaration') indexTsModule(out, source, body, next);
}

function indexExpressionStatement(out: EnclosingSymbol[], source: string, stmt: AstNode, prefix: string | null): void {
  const expr = unwrapExpr(stmt.expression as AstNode | undefined);
  if (!expr) return;
  if (expr.type === 'AssignmentExpression') {
    const left = exprChainLabel(expr.left as AstNode | undefined), right = unwrapExpr(expr.right as AstNode | undefined);
    if (!right) return;
    if (left === 'module.exports') {
      if (right.type === 'ObjectExpression') indexObjectExpr(out, source, right, prefix);
      else if (right.type === 'ClassExpression') indexClassBody(out, source, right, null, prefix);
      else if (isDirectCallable(right) || isFactoryCall(right)) { const fnId = right.type === 'FunctionExpression' ? nodeIdName(right) : null; pushSpanSymbol(out, source, stmt, fnId ?? '<default>', !fnId); }
      return;
    }
    const cleanLeft = left?.replace(/^(?:module\.)?exports\./, '') ?? null;
    if (cleanLeft && (isDirectCallable(right) || isFactoryCall(right))) pushSpanSymbol(out, source, stmt, joinPrefix(prefix, cleanLeft), false);
    else if (cleanLeft && right.type === 'ObjectExpression') indexObjectExpr(out, source, right, joinPrefix(prefix, cleanLeft));
  } else if (isFactoryCall(expr)) indexCallbackCall(out, source, expr, prefix);
}

function indexStatementList(out: EnclosingSymbol[], source: string, stmts: AstNode[], prefix: string | null): void {
  const pushFn = (span: AstNode, fnNode: AstNode) => { const id = nodeIdName(fnNode); pushSpanSymbol(out, source, span, id ? joinPrefix(prefix, id) : '<default>', !id); };
  for (const stmt of stmts) {
    if (stmt.type === 'FunctionDeclaration') pushFn(stmt, stmt);
    else if (stmt.type === 'ClassDeclaration') indexClassBody(out, source, stmt, null, prefix);
    else if (stmt.type === 'VariableDeclaration') indexVariableDeclaration(out, source, stmt, stmt, prefix);
    else if (stmt.type === 'ExportNamedDeclaration') {
      const inner = stmt.declaration as AstNode | undefined;
      if (inner?.type === 'FunctionDeclaration') pushFn(stmt, inner);
      else if (inner?.type === 'VariableDeclaration') indexVariableDeclaration(out, source, inner, stmt, prefix);
      else if (inner?.type === 'ClassDeclaration') indexClassBody(out, source, inner, null, prefix, stmt);
      else if (inner?.type === 'TSModuleDeclaration') indexTsModule(out, source, inner, prefix);
    } else if (stmt.type === 'ExportDefaultDeclaration') {
      const inner = unwrapExpr(stmt.declaration as AstNode | undefined);
      if (inner && (inner.type === 'FunctionDeclaration' || isDirectCallable(inner) || isFactoryCall(inner))) pushFn(stmt, inner);
      else if (inner && (inner.type === 'ClassDeclaration' || inner.type === 'ClassExpression')) indexClassBody(out, source, inner, '<default-class>', prefix, stmt);
      else if (inner?.type === 'ObjectExpression') indexObjectExpr(out, source, inner, prefix ?? 'default');
    } else if (stmt.type === 'TSModuleDeclaration') indexTsModule(out, source, stmt, prefix);
    else if (stmt.type === 'ExpressionStatement') indexExpressionStatement(out, source, stmt, prefix);
  }
}

function indexPythonSymbols(source: string, pythonBin?: string): { ok: true; symbols: EnclosingSymbol[] } | { ok: false; reason: 'ast_parse_failed' } {
  const normalized = normalizeLineEndings(source);
  const candidates = pythonBin ? [pythonBin] : process.platform === 'win32' ? ['python3', 'python'] : ['python3'];
  let stdout: string | null = null;
  for (const bin of candidates) {
    const res = spawnSync(bin, ['-I', '-S', '-c', PYTHON_AST_SCRIPT], { input: normalized, encoding: 'utf8', timeout: PYTHON_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
    if (!res.error && res.status === 0 && typeof res.stdout === 'string') { stdout = res.stdout; break; }
    const code = (res.error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT' && !(process.platform === 'win32' && res.status === 9009)) return { ok: false, reason: 'ast_parse_failed' };
  }
  if (stdout === null) return { ok: false, reason: 'ast_parse_failed' };
  let parsed: { symbols?: Array<{ name: string; startLine: number; endLine: number; anonymous?: boolean; classDecLines?: [number, number] | null }> };
  try { parsed = JSON.parse(stdout); } catch { return { ok: false, reason: 'ast_parse_failed' }; }
  if (!Array.isArray(parsed.symbols)) return { ok: false, reason: 'ast_parse_failed' };
  const lines = normalized.split('\n'), symbols: EnclosingSymbol[] = [];
  for (const s of parsed.symbols) {
    if (typeof s.name !== 'string' || !Number.isInteger(s.startLine) || !Number.isInteger(s.endLine) || s.startLine < 1 || s.endLine < s.startLine || s.endLine > lines.length) return { ok: false, reason: 'ast_parse_failed' };
    let payload = lines.slice(s.startLine - 1, s.endLine).join('\n');
    if (Array.isArray(s.classDecLines) && s.classDecLines.length === 2) {
      const [ds, de] = s.classDecLines;
      if (Number.isInteger(ds) && Number.isInteger(de) && ds >= 1 && de >= ds && de <= lines.length) payload = `${lines.slice(ds - 1, de).join('\n')}\n${payload}`;
    }
    symbols.push({ name: s.name, startLine: s.startLine, endLine: s.endLine, bodySha256: sha256Hex(payload), anonymous: Boolean(s.anonymous) });
  }
  return { ok: true, symbols };
}

export function indexFileSymbols(filePath: string, source: string, pythonBin?: string): { ok: true; symbols: EnclosingSymbol[] } | { ok: false; reason: 'unsupported_language' | 'ast_parse_failed' } {
  if (JSTS_EXT_RE.test(filePath)) {
    const program = parseJsTsAst(filePath, source);
    if (!program || !Array.isArray(program.body)) return { ok: false, reason: 'ast_parse_failed' };
    const symbols: EnclosingSymbol[] = [];
    indexStatementList(symbols, source, program.body as AstNode[], null);
    return { ok: true, symbols };
  }
  return PY_EXT_RE.test(filePath) ? indexPythonSymbols(source, pythonBin) : { ok: false, reason: 'unsupported_language' };
}

function selectNarrowestSymbol(symbols: EnclosingSymbol[], line: number): EnclosingSymbol | null {
  let best: EnclosingSymbol | null = null;
  for (const sym of symbols) if (line >= sym.startLine && line <= sym.endLine && (!best || sym.endLine - sym.startLine < best.endLine - best.startLine)) best = sym;
  return best;
}

export function findEnclosingSymbol(filePath: string, source: string, line: number, pythonBin?: string): { ok: true; symbol: EnclosingSymbol } | { ok: false; reason: 'unsupported_language' | 'invalid_anchor_line' | 'ast_parse_failed' | 'no_enclosing_symbol' } {
  if (!Number.isInteger(line) || line < 1 || line > normalizeLineEndings(source).split('\n').length) return { ok: false, reason: 'invalid_anchor_line' };
  const indexed = indexFileSymbols(filePath, source, pythonBin);
  if (!indexed.ok) return indexed;
  const best = selectNarrowestSymbol(indexed.symbols, line);
  return best ? { ok: true, symbol: best } : { ok: false, reason: 'no_enclosing_symbol' };
}

export function parseUnifiedDiff(diffText: string, repoPrefix = ''): { lines: DiffHunkLine[]; hasModifications: boolean; deletedFiles: Set<string> } {
  const out: DiffHunkLine[] = [], deletedFiles = new Set<string>();
  const pfx = repoPrefix ? `${repoPrefix.replace(/^\/+|\/+$/g, '')}/` : '';
  const mapPath = (raw: string): string | null => { const n = normalizeDismissalPath(raw); return n && pfx && n.startsWith(pfx) ? n.slice(pfx.length) : n; };
  let hasModifications = false, currentFile: string | null = null, oldFile: string | null = null, oldLeft = 0, newLeft = 0, newLine = 0;
  for (const rawLine of normalizeLineEndings(diffText).split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      if (rawLine.startsWith('\\')) continue;
      const ch = rawLine[0];
      if (ch === '+' || ch === '-' || ch === ' ' || rawLine === '') {
        const kind: '+' | '-' | ' ' = ch === '+' || ch === '-' ? ch : ' ';
        if (kind !== ' ') hasModifications = true;
        if (currentFile) out.push({ filePath: currentFile, newLine, kind, text: ch ? rawLine.slice(1) : '' });
        if (kind !== '-') { newLine++; if (newLeft > 0) newLeft--; }
        if (kind !== '+' && oldLeft > 0) oldLeft--;
        continue;
      }
      oldLeft = 0; newLeft = 0;
    }
    if (rawLine.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(rawLine);
      oldFile = m ? mapPath(m[1]!) : null; currentFile = m ? mapPath(m[2]!) : null;
    } else if (/^(?:rename (?:from|to)|(?:new|deleted) file mode|Binary files|GIT binary patch)\b/.test(rawLine)) {
      hasModifications = true;
    } else if (rawLine.startsWith('--- ')) {
      const raw = rawLine.slice(4).split('\t')[0]!.trim().replace(/^a\//, '');
      oldFile = raw === '/dev/null' ? null : mapPath(raw);
    } else if (rawLine.startsWith('+++ ')) {
      const raw = rawLine.slice(4).split('\t')[0]!.trim().replace(/^b\//, '');
      if (raw === '/dev/null') { currentFile = oldFile; if (oldFile) deletedFiles.add(oldFile); } else currentFile = mapPath(raw);
    } else {
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(rawLine);
      if (hunk) { oldLeft = hunk[2] !== undefined ? Number(hunk[2]) : 1; newLine = Number(hunk[3]); newLeft = hunk[4] !== undefined ? Number(hunk[4]) : 1; }
    }
  }
  return { lines: out, hasModifications, deletedFiles };
}

function loadRepoDiff(repoRoot: string, diffBase: string): DiffState {
  const trimmed = diffBase.trim();
  if (!trimmed || trimmed.startsWith('-')) return { ok: false, detail: `invalid diff-base revision: ${JSON.stringify(diffBase)}` };
  const topLevel = runGit(repoRoot, ['rev-parse', '--show-toplevel'])?.trim();
  if (!topLevel) return { ok: false, detail: 'git rev-parse --show-toplevel failed' };
  const rel = path.relative(safeRealpath(topLevel), safeRealpath(path.resolve(repoRoot))).replace(/\\/g, '/');
  const repoPrefix = rel && !rel.startsWith('..') && rel !== '.' ? rel : '';
  const baseSha = runGit(topLevel, ['rev-parse', '--verify', `${trimmed}^{commit}`])?.trim();
  if (!baseSha) return { ok: false, detail: `unable to resolve diff-base ${trimmed}` };
  const diffOut = runGit(topLevel, ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', '--unified=3', '--no-color', baseSha, '--'], 30_000, 32 * 1024 * 1024);
  if (diffOut === null) return { ok: false, detail: `git diff failed for ${trimmed}` };
  const parsed = parseUnifiedDiff(diffOut, repoPrefix);
  const untracked = runGit(topLevel, ['-c', 'core.quotePath=false', 'ls-files', '-z', '--others', '--exclude-standard']);
  if (untracked === null) return { ok: false, detail: 'git ls-files --others failed' };
  let totalBytes = 0, totalLines = 0;
  const pfx = repoPrefix ? `${repoPrefix}/` : '';
  for (const relPath of untracked.split('\0')) {
    const rawNorm = relPath ? normalizeDismissalPath(relPath) : null;
    if (!rawNorm) continue;
    const norm = pfx && rawNorm.startsWith(pfx) ? rawNorm.slice(pfx.length) : rawNorm;
    try {
      const st = fs.lstatSync(path.join(topLevel, relPath));
      if (!st.isFile()) continue;
      if (st.size > MAX_UNTRACKED_FILE_BYTES || totalBytes + st.size > MAX_TOTAL_UNTRACKED_BYTES) return { ok: false, detail: `untracked files exceed diff scan cap at ${norm}` };
      const buf = fs.readFileSync(path.join(topLevel, relPath));
      if (buf.subarray(0, 1024).includes(0)) continue;
      totalBytes += buf.length;
      const fileLines = normalizeLineEndings(buf.toString('utf8')).split('\n');
      totalLines += fileLines.length;
      if (totalLines > MAX_TOTAL_UNTRACKED_LINES) return { ok: false, detail: `untracked line count exceeds diff scan cap at ${norm}` };
      for (let i = 0; i < fileLines.length; i++) parsed.lines.push({ filePath: norm, newLine: i + 1, kind: '+', text: fileLines[i]! });
      if (fileLines.length > 0) parsed.hasModifications = true;
    } catch { return { ok: false, detail: `unable to read untracked file: ${norm}` }; }
  }
  return { ok: true, lines: parsed.lines, hasModifications: parsed.hasModifications, deletedFiles: parsed.deletedFiles, topLevel, baseSha, repoPrefix };
}

function extractLocalAliases(source: string, idents: string[], sourceFilePath?: string): string[] {
  const aliases = new Set<string>();
  const addFrom = (re: RegExp, skip?: string) => { for (const m of source.matchAll(re)) if (m[1] && m[1] !== skip && !RESERVED_ALIAS.has(m[1])) aliases.add(m[1]); };
  for (const id of idents) {
    const esc = escapeRe(id);
    addFrom(new RegExp(`import\\s*\\{[^}]*(?<![A-Za-z0-9_$])${esc}\\s+as\\s+([A-Za-z_$][A-Za-z0-9_$]*)`, 'g'), id);
    addFrom(new RegExp(`from\\s+\\S+\\s+import\\s+[^\\n]*(?<![A-Za-z0-9_$])${esc}\\s+as\\s+([A-Za-z_][A-Za-z0-9_]*)`, 'g'), id);
    addFrom(new RegExp(`\\{[^}]*(?<![A-Za-z0-9_$])${esc}\\s*:\\s*([A-Za-z_$][A-Za-z0-9_$]*)\\b[^}]*\\}\\s*=\\s*require\\s*\\(`, 'g'), id);
    addFrom(new RegExp(`(?:^|[\\n;])\\s*(?:export\\s+)?(?:(?:const|let|var)\\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\\s*=\\s*(?:[A-Za-z_$][A-Za-z0-9_$]*\\.)?${esc}(?![A-Za-z0-9_$])`, 'g'), id);
  }
  if (sourceFilePath) {
    const rawStem = path.posix.basename(sourceFilePath).replace(/\.[^.]+$/, '');
    const stem = rawStem === 'index' ? path.posix.basename(path.posix.dirname(sourceFilePath)) : rawStem;
    if (stem && /^[A-Za-z0-9._-]+$/.test(stem)) {
      const escStem = escapeRe(stem);
      addFrom(new RegExp(`import\\s+([A-Za-z_$][A-Za-z0-9_$]*)\\s*(?:,\\s*\\{[^}]*\\}\\s*)?from\\s+['"][^'"]*(?:/|^)${escStem}(?:\\.[A-Za-z0-9]+)?['"]`, 'g'));
      addFrom(new RegExp(`(?:const|let|var)\\s+([A-Za-z_$][A-Za-z0-9_$]*)\\s*=\\s*require\\s*\\(\\s*['"][^'"]*(?:/|^)${escStem}(?:\\.[A-Za-z0-9]+)?['"]\\s*\\)`, 'g'));
    }
  }
  return [...aliases];
}

function checkCallerModified(record: DismissalRecord, headSymbol: EnclosingSymbol, diffState: DiffState | null, getFileInfo: (filePath: string) => CachedFileInfo | null): { ok: true } | { ok: false; reason: 'diff_unavailable' | 'anonymous_symbol_with_diff' | 'caller_modified'; detail: string } {
  if (!diffState) return { ok: true };
  if (!diffState.ok) return { ok: false, reason: 'diff_unavailable', detail: diffState.detail };
  if (!diffState.hasModifications) return { ok: true };
  const idents = headSymbol.anonymous ? [] : extractCallerCheckIdentifiers(record.enclosing_symbol_name);
  if (idents.length === 0) return { ok: false, reason: 'anonymous_symbol_with_diff', detail: `anonymous symbol "${record.enclosing_symbol_name}" cannot be verified against a non-empty diff` };
  const toPatterns = (names: string[]) => names.map((id) => ({ id, re: new RegExp(`(?<![A-Za-z0-9_$])${escapeRe(id)}(?![A-Za-z0-9_$])`) }));
  const basePatterns = toPatterns(idents), modifiedByFile = new Map<string, number[]>(), patCache = new Map<string, ReturnType<typeof toPatterns>>();
  const topReader = diffState.topLevel ? defaultSafeRepoReader(diffState.topLevel) : null;
  const resolveFileInfo = (fp: string): { source: string; info: CachedFileInfo | null } | null => {
    const info = getFileInfo(fp);
    if (info) return { source: info.source, info };
    const topSrc = topReader ? topReader(fp) : null;
    return topSrc !== null ? { source: topSrc, info: null } : null;
  };
  const patternsForFile = (fp: string) => {
    let pats = patCache.get(fp);
    if (!pats) {
      const resolved = resolveFileInfo(fp);
      const aliases = resolved ? extractLocalAliases(resolved.source, idents, record.file_path) : [];
      pats = aliases.length > 0 ? toPatterns([...idents, ...aliases]) : basePatterns;
      patCache.set(fp, pats);
    }
    return pats;
  };
  for (const h of diffState.lines) {
    if (h.filePath === record.file_path && h.newLine !== null && h.newLine <= headSymbol.endLine && (h.kind === '-' ? h.newLine > headSymbol.startLine : h.newLine >= headSymbol.startLine)) continue;
    if ((h.kind === '+' || h.kind === '-') && h.newLine !== null) {
      const list = modifiedByFile.get(h.filePath) ?? [];
      list.push(h.newLine);
      if (h.kind === '-' && h.newLine > 1) list.push(h.newLine - 1);
      modifiedByFile.set(h.filePath, list);
    }
    for (const { id, re } of patternsForFile(h.filePath)) if (re.test(h.text)) return { ok: false, reason: 'caller_modified', detail: `symbol "${id}" referenced in modified diff hunk at ${h.filePath}:${h.newLine ?? '?'}` };
  }
  for (const [fp, modLines] of modifiedByFile) {
    const resolved = resolveFileInfo(fp);
    if (!resolved) {
      if (diffState.topLevel && !diffState.deletedFiles.has(fp)) return { ok: false, reason: 'diff_unavailable', detail: `unable to inspect modified file ${fp} at HEAD` };
      continue;
    }
    const pats = patternsForFile(fp), info = resolved.info;
    if (!info || !info.symbols.ok) {
      for (const { id, re } of pats) if (re.test(resolved.source)) return { ok: false, reason: 'caller_modified', detail: `symbol "${id}" referenced in modified unparsed file ${fp}` };
      continue;
    }
    const checked = new Set<string>();
    let topLevelTouched = false;
    for (const ln of modLines) {
      const sym = selectNarrowestSymbol(info.symbols.symbols, Math.min(Math.max(1, ln), info.lines.length));
      if (!sym) { topLevelTouched = true; continue; }
      if (fp === record.file_path && sym.startLine === headSymbol.startLine && sym.endLine === headSymbol.endLine) continue;
      const key = `${sym.startLine}:${sym.endLine}`;
      if (checked.has(key)) continue;
      checked.add(key);
      const body = info.lines.slice(sym.startLine - 1, sym.endLine).join('\n');
      for (const { id, re } of pats) if (re.test(body)) return { ok: false, reason: 'caller_modified', detail: `symbol "${id}" referenced in modified caller "${sym.name}" at ${fp}:${sym.startLine}` };
    }
    if (topLevelTouched) {
      for (let i = 0; i < info.lines.length; i++) {
        const line = info.lines[i]!;
        if (/^\s*(?:import|from)\b|^\s*export\s+(?:type\s+)?\{|^\s*export\s+default\s+[A-Za-z_$][A-Za-z0-9_$]*\s*;?\s*$/.test(line) || selectNarrowestSymbol(info.symbols.symbols, i + 1)) continue;
        for (const { id, re } of pats) if (re.test(line)) return { ok: false, reason: 'caller_modified', detail: `symbol "${id}" referenced at modified top-level in ${fp}:${i + 1}` };
      }
    }
  }
  return { ok: true };
}

function pickAliasedString(obj: Record<string, unknown>, canonical: string, alias: string): { ok: true; value: string } | { ok: false; detail: string } {
  const hasC = Object.prototype.hasOwnProperty.call(obj, canonical) && obj[canonical] !== undefined;
  const hasA = Object.prototype.hasOwnProperty.call(obj, alias) && obj[alias] !== undefined;
  if (!hasC && !hasA) return { ok: false, detail: `missing ${canonical}` };
  if ((hasC && typeof obj[canonical] !== 'string') || (hasA && typeof obj[alias] !== 'string')) return { ok: false, detail: `${canonical} must be a string` };
  if (hasC && hasA && obj[canonical] !== obj[alias]) return { ok: false, detail: `conflicting ${canonical} and ${alias}` };
  return { ok: true, value: String(hasC ? obj[canonical] : obj[alias]) };
}

export function validateDismissalRecord(raw: unknown): { ok: true; record: DismissalRecord } | { ok: false; id?: string; detail: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, detail: 'record must be a JSON object' };
  const obj = raw as Record<string, unknown>;
  const idHint = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : undefined;
  if (obj.id !== undefined && !idHint) return { ok: false, detail: 'id must be a non-empty string' };
  if (obj.schema_version !== undefined && obj.schema_version !== DISMISSAL_SCHEMA_VERSION) return { ok: false, id: idHint, detail: `unsupported schema_version: ${String(obj.schema_version)}` };
  const filePath = typeof obj.file_path === 'string' ? normalizeDismissalPath(obj.file_path) : null;
  if (!filePath) return { ok: false, id: idHint, detail: 'invalid or missing file_path' };
  const symName = pickAliasedString(obj, 'enclosing_symbol_name', 'enclosing_symbol');
  if (!symName.ok || !symName.value.trim()) return { ok: false, id: idHint, detail: symName.ok ? 'empty enclosing_symbol_name' : symName.detail };
  const bodyHash = typeof obj.enclosing_symbol_body_sha256 === 'string' ? obj.enclosing_symbol_body_sha256.trim() : '';
  if (!SHA256_HEX_RE.test(bodyHash)) return { ok: false, id: idHint, detail: 'invalid enclosing_symbol_body_sha256' };
  const quoteHash = pickAliasedString(obj, 'anchor_line_quote_sha256', 'anchor_quote_sha256');
  if (!quoteHash.ok || !SHA256_HEX_RE.test(quoteHash.value.trim())) return { ok: false, id: idHint, detail: quoteHash.ok ? 'invalid anchor_line_quote_sha256' : quoteHash.detail };
  const created = pickAliasedString(obj, 'created_at', 'dismissed_at');
  if (!created.ok || parseStrictIso8601Ms(created.value) === null) return { ok: false, id: idHint, detail: created.ok ? 'invalid ISO-8601 created_at' : created.detail };
  const ttl = obj.expires_after_days === undefined ? DEFAULT_DISMISSAL_TTL_DAYS : obj.expires_after_days;
  if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0 || ttl > MAX_DISMISSAL_TTL_DAYS) return { ok: false, id: idHint, detail: `expires_after_days must be in (0, ${MAX_DISMISSAL_TTL_DAYS}]` };
  if (obj.anchor_line !== undefined && (!Number.isInteger(obj.anchor_line) || (obj.anchor_line as number) < 1)) return { ok: false, id: idHint, detail: 'anchor_line must be a positive integer' };
  if (obj.symbol_relative_line !== undefined && (!Number.isInteger(obj.symbol_relative_line) || (obj.symbol_relative_line as number) < 0)) return { ok: false, id: idHint, detail: 'symbol_relative_line must be a non-negative integer' };
  if (obj.created_at_commit !== undefined && (typeof obj.created_at_commit !== 'string' || !GIT_SHA_RE.test(obj.created_at_commit.trim()))) return { ok: false, id: idHint, detail: 'created_at_commit must be a full lowercase git SHA (40 or 64 hex)' };
  if (obj.reason !== undefined && typeof obj.reason !== 'string') return { ok: false, id: idHint, detail: 'reason must be a string' };
  const id = idHint ?? `dism_${sha256Hex(`${filePath}:${symName.value.trim()}:${bodyHash}:${quoteHash.value.trim()}`).slice(0, 12)}`;
  return { ok: true, record: { schema_version: DISMISSAL_SCHEMA_VERSION, id, file_path: filePath, enclosing_symbol_name: symName.value.trim(), enclosing_symbol_body_sha256: bodyHash, anchor_line_quote_sha256: quoteHash.value.trim(), anchor_line: obj.anchor_line as number | undefined, symbol_relative_line: obj.symbol_relative_line as number | undefined, created_at_commit: typeof obj.created_at_commit === 'string' ? obj.created_at_commit.trim() : undefined, created_at: created.value.trim(), expires_after_days: ttl, reason: typeof obj.reason === 'string' && obj.reason.trim() ? obj.reason.trim() : undefined } };
}

const safeRealpath = (p: string): string => { try { return fs.realpathSync(p); } catch { return p; } };

export function defaultDismissalStorePath(repoRoot: string, env: StateRootEnv = process.env): string {
  const canonical = safeRealpath(path.resolve(repoRoot));
  const common = runGit(canonical, ['rev-parse', '--git-common-dir'], 5_000)?.trim();
  let keySource = canonical;
  if (common) {
    keySource = safeRealpath(path.resolve(canonical, common));
    const top = runGit(canonical, ['rev-parse', '--show-toplevel'], 5_000)?.trim();
    const sub = top ? path.relative(safeRealpath(top), canonical).replace(/\\/g, '/') : '';
    if (sub && sub !== '.' && !sub.startsWith('..')) keySource = `${keySource}\0${sub}`;
  }
  const base = path.basename(canonical).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'repo';
  return path.join(resolveStateRoot(env), 'review-dismissals', `${base}-${sha256Hex(keySource).slice(0, 12)}.jsonl`);
}

export function loadDismissalStore(storePath: string): { records: DismissalRecord[]; invalid: Array<{ line: number; id?: string; detail: string }>; loadError?: string } {
  if (!fs.existsSync(storePath)) return { records: [], invalid: [] };
  let raw: string;
  try {
    if (!fs.statSync(storePath).isFile()) return { records: [], invalid: [], loadError: 'dismissals path is not a regular file' };
    raw = fs.readFileSync(storePath, 'utf8');
  } catch (err) { return { records: [], invalid: [], loadError: err instanceof Error ? err.message : String(err) }; }
  const records: DismissalRecord[] = [], invalid: Array<{ line: number; id?: string; detail: string }> = [];
  const lines = normalizeLineEndings(raw).split('\n');
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch (err) { invalid.push({ line: i + 1, detail: `malformed JSON: ${err instanceof Error ? err.message : String(err)}` }); continue; }
    const checked = validateDismissalRecord(parsed);
    if (checked.ok) records.push(checked.record); else invalid.push({ line: i + 1, id: checked.id, detail: checked.detail });
  }
  return { records, invalid };
}

export function createDismissalRecord(input: CreateDismissalInput): DismissalRecord {
  const filePath = normalizeDismissalPath(input.filePath);
  if (!filePath) throw new Error(`invalid repo-relative file_path: ${input.filePath}`);
  if (!Number.isInteger(input.line) || input.line < 1) throw new Error(`invalid 1-based line number: ${String(input.line)}`);
  const ttl = input.expiresAfterDays ?? DEFAULT_DISMISSAL_TTL_DAYS;
  if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0 || ttl > MAX_DISMISSAL_TTL_DAYS) throw new Error(`expires_after_days must be in (0, ${MAX_DISMISSAL_TTL_DAYS}]: ${String(ttl)}`);
  const nowMs = resolveNowMs(input.now);
  if (nowMs === null) throw new Error('invalid created_at timestamp');
  const source = (input.readFile ?? defaultSafeRepoReader(input.repoRoot ?? process.cwd()))(filePath);
  if (source === null) throw new Error(`unable to read source file: ${filePath}`);
  const symRes = findEnclosingSymbol(filePath, source, input.line, input.pythonBin);
  if (!symRes.ok) throw new Error(`cannot dismiss ${filePath}:${input.line}: ${symRes.reason}`);
  const anchorHash = hashAnchorLineQuote(normalizeLineEndings(source).split('\n')[input.line - 1] ?? '');
  if (!anchorHash) throw new Error(`cannot dismiss blank anchor line at ${filePath}:${input.line}`);
  const cleanTree = input.repoRoot && !input.readFile ? runGit(input.repoRoot, ['status', '--porcelain'], 5_000) : null;
  const headSha = cleanTree !== null && cleanTree.trim() === '' ? runGit(input.repoRoot!, ['rev-parse', '--verify', 'HEAD'], 5_000)?.trim() : undefined;
  const createdAt = new Date(nowMs).toISOString();
  const id = input.id?.trim() || `dism_${sha256Hex(`${filePath}:${symRes.symbol.name}:${symRes.symbol.bodySha256}:${anchorHash}:${createdAt}`).slice(0, 12)}`;
  return { schema_version: DISMISSAL_SCHEMA_VERSION, id, file_path: filePath, enclosing_symbol_name: symRes.symbol.name, enclosing_symbol_body_sha256: symRes.symbol.bodySha256, anchor_line_quote_sha256: anchorHash, anchor_line: input.line, symbol_relative_line: input.line - symRes.symbol.startLine, created_at_commit: headSha && GIT_SHA_RE.test(headSha) ? headSha : undefined, created_at: createdAt, expires_after_days: ttl, reason: input.reason?.trim() ? input.reason.trim() : undefined };
}

export function appendDismissalRecord(storePath: string, record: DismissalRecord): void {
  const checked = validateDismissalRecord(record);
  if (!checked.ok) throw new Error(`invalid dismissal record: ${checked.detail}`);
  fs.mkdirSync(path.dirname(storePath), { recursive: true, mode: 0o700 });
  if (!fs.constants.O_NOFOLLOW) { try { if (fs.lstatSync(storePath).isSymbolicLink()) throw new Error(`refusing to write symlink dismissal store: ${storePath}`); } catch (err) { if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err; } }
  let fd: number;
  try { fd = fs.openSync(storePath, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0), 0o600); } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ELOOP') throw new Error(`refusing to write symlink dismissal store: ${storePath}`);
    throw err;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`refusing to write non-regular dismissal store: ${storePath}`);
    let lead = '';
    if (st.size > 0) { const b = Buffer.alloc(1); if (fs.readSync(fd, b, 0, 1, st.size - 1) === 1 && b[0] !== 0x0a) lead = '\n'; }
    fs.writeSync(fd, lead + JSON.stringify(checked.record) + '\n', null, 'utf8');
  } finally { fs.closeSync(fd); }
}

function findingQuoteMatchesLine(quote: string, sourceLine: string, expectedHash: string, requireExactHash: boolean): boolean {
  const trimmed = quote.trim();
  if (!trimmed) return !requireExactHash;
  const normSource = normalizeAnchorLine(sourceLine);
  for (const ql of normalizeLineEndings(trimmed).split('\n').map((l) => l.replace(/^\s*[+-](?=\s|\S)/, '').trim()).filter(Boolean)) {
    if (hashAnchorLineQuote(ql) === expectedHash) return true;
    if (!requireExactHash) { const n = normalizeAnchorLine(ql); if (n.length >= 4 && normSource.includes(n)) return true; }
  }
  return false;
}

function resolveDiffForRecord(record: DismissalRecord, ctx: EvalContext): DiffState | null {
  const base = ctx.getBaseDiff();
  if (!base || !base.ok || !record.created_at_commit || !base.topLevel || !base.baseSha || record.created_at_commit === base.baseSha) return base;
  let resolved = ctx.commitDiffCache.get(record.created_at_commit);
  if (!resolved) { resolved = loadRepoDiff(ctx.repoRoot, record.created_at_commit); ctx.commitDiffCache.set(record.created_at_commit, resolved); }
  return resolved;
}

function evaluateRecordAgainstAnchor(record: DismissalRecord, anchorLine: number, quote: string, headSymbol: EnclosingSymbol, sourceLines: string[], ctx: EvalContext): { matched: true; lineShiftDelta: number } | { matched: false; relevant: boolean; reason: DismissalRefusalReason; detail: string } {
  const createdMs = parseStrictIso8601Ms(record.created_at);
  const symbolMatches = headSymbol.name === record.enclosing_symbol_name;
  const quoteHere = hashAnchorLineQuote(sourceLines[anchorLine - 1] ?? '') === record.anchor_line_quote_sha256;
  const relevant = symbolMatches || quoteHere;
  if (createdMs === null || ctx.nowMs === null || createdMs > ctx.nowMs + MS_PER_DAY || ctx.nowMs > createdMs + record.expires_after_days * MS_PER_DAY) return { matched: false, relevant, reason: 'expired', detail: `dismissal ${record.id} expired or future-dated (created ${record.created_at}, ttl ${record.expires_after_days}d)` };
  if (!symbolMatches) return { matched: false, relevant: quoteHere, reason: 'symbol_name_mismatch', detail: `enclosing symbol changed from "${record.enclosing_symbol_name}" to "${headSymbol.name}"` };
  if (headSymbol.bodySha256 !== record.enclosing_symbol_body_sha256) return { matched: false, relevant: true, reason: 'symbol_body_changed', detail: `enclosing symbol "${headSymbol.name}" body SHA-256 changed` };
  const targetLine = record.symbol_relative_line !== undefined ? headSymbol.startLine + record.symbol_relative_line : anchorLine;
  if (targetLine < headSymbol.startLine || targetLine > headSymbol.endLine || targetLine < 1 || targetLine > sourceLines.length) return { matched: false, relevant: true, reason: 'anchor_quote_changed', detail: `expected anchor line ${targetLine} outside symbol bounds` };
  const targetSourceLine = sourceLines[targetLine - 1] ?? '';
  if (hashAnchorLineQuote(targetSourceLine) !== record.anchor_line_quote_sha256) return { matched: false, relevant: true, reason: 'anchor_quote_changed', detail: `anchor line quote SHA-256 mismatch at line ${targetLine}` };
  const delta = Math.abs(anchorLine - targetLine);
  if (delta > 0 && quoteHere) return { matched: false, relevant: true, reason: 'anchor_quote_changed', detail: `reported line ${anchorLine} independently matches anchor quote (refusing relocation to line ${targetLine})` };
  if (delta > 2 || !findingQuoteMatchesLine(quote, targetSourceLine, record.anchor_line_quote_sha256, delta > 0)) return { matched: false, relevant: delta <= 2, reason: 'anchor_quote_changed', detail: `finding at line ${anchorLine} does not match dismissed anchor line ${targetLine}` };
  const caller = checkCallerModified(record, headSymbol, resolveDiffForRecord(record, ctx), ctx.getFileInfo);
  if (!caller.ok) return { matched: false, relevant: true, reason: caller.reason, detail: caller.detail };
  return { matched: true, lineShiftDelta: record.anchor_line !== undefined ? targetLine - record.anchor_line : 0 };
}

function collectValidatedRecords(opts: DismissalMemoryOptions, stale: StaleInvalidation[]): DismissalRecord[] {
  const valid: DismissalRecord[] = [];
  if (opts.dismissalPath !== undefined) {
    const loaded = loadDismissalStore(opts.dismissalPath);
    if (loaded.loadError) stale.push({ finding_path: opts.dismissalPath, finding_line: 0, reason: 'invalid_record', detail: loaded.loadError });
    valid.push(...loaded.records);
    for (const bad of loaded.invalid) stale.push({ finding_path: opts.dismissalPath, finding_line: bad.line, dismissal_id: bad.id, reason: 'invalid_record', detail: bad.detail });
  }
  for (const raw of opts.dismissals ?? []) {
    const checked = validateDismissalRecord(raw);
    if (checked.ok) valid.push(checked.record);
    else stale.push({ finding_path: typeof raw?.file_path === 'string' ? raw.file_path : '<unknown>', finding_line: typeof raw?.anchor_line === 'number' ? raw.anchor_line : 0, dismissal_id: checked.id, reason: 'invalid_record', detail: checked.detail });
  }
  return valid;
}

function matchSingleAnchor(rawPath: string, line: number, quote: string, ctx: EvalContext): { matched: true; record: DismissalRecord; symbol: EnclosingSymbol; lineShiftDelta: number } | { matched: false; refusals: StaleInvalidation[] } {
  const normPath = normalizeDismissalPath(rawPath);
  const candidates = normPath ? ctx.byFile.get(normPath) : undefined;
  if (!normPath || !candidates || candidates.length === 0) return { matched: false, refusals: [] };
  const fail = (reason: DismissalRefusalReason, detail: string) => ({ matched: false as const, refusals: [{ finding_path: normPath, finding_line: line, dismissal_id: candidates[0]!.id, reason, detail }] });
  if (ctx.nowMs === null) return fail('expired', 'invalid evaluation timestamp');
  const info = ctx.getFileInfo(normPath);
  if (!info) return fail('source_unavailable', `unable to read ${normPath} at HEAD`);
  if (!info.symbols.ok) return fail(info.symbols.reason, `fail-closed: ${info.symbols.reason} for ${normPath}`);
  if (!Number.isInteger(line) || line < 1 || line > info.lines.length) return fail('invalid_anchor_line', `line ${line} outside file bounds (1..${info.lines.length})`);
  const headSymbol = selectNarrowestSymbol(info.symbols.symbols, line);
  if (!headSymbol) return fail('no_enclosing_symbol', `no enclosing callable symbol at ${normPath}:${line}`);
  const refusals: StaleInvalidation[] = [];
  for (const rec of candidates) {
    const verdict = evaluateRecordAgainstAnchor(rec, line, quote, headSymbol, info.lines, ctx);
    if (verdict.matched) return { matched: true, record: rec, symbol: headSymbol, lineShiftDelta: verdict.lineShiftDelta };
    if (verdict.relevant) refusals.push({ finding_path: normPath, finding_line: line, dismissal_id: rec.id, reason: verdict.reason, detail: verdict.detail });
  }
  return { matched: false, refusals };
}

function filterFindingsBucket(findings: CanonicalFinding[], ctx: EvalContext): CanonicalFinding[] {
  const kept: CanonicalFinding[] = [];
  for (const finding of findings) {
    const primary = matchSingleAnchor(finding.path, finding.line, finding.quote, ctx);
    if (!primary.matched) { ctx.stale.push(...primary.refusals); kept.push(finding); continue; }
    const pNorm = normalizeDismissalPath(finding.path);
    const undismissed = (finding.anchors ?? []).find((a) => (normalizeDismissalPath(a.path) !== pNorm || a.line !== finding.line) && !matchSingleAnchor(a.path, a.line, '', ctx).matched);
    if (undismissed) {
      ctx.stale.push({ finding_path: primary.record.file_path, finding_line: finding.line, dismissal_id: primary.record.id, reason: 'anchor_quote_changed', detail: `merged finding has undismissed anchor at ${undismissed.path}:${undismissed.line}` });
      kept.push(finding);
    } else ctx.suppressed.push({ finding, dismissal_id: primary.record.id, reason: primary.record.reason, matched_symbol: primary.symbol.name, line_shift_delta: primary.lineShiftDelta });
  }
  return kept;
}

export function applyDismissalMemory(input: DismissalFilterInput, opts: DismissalMemoryOptions = {}): DismissalFilterOutcome {
  const suppressed: SuppressedFinding[] = [], stale: StaleInvalidation[] = [];
  const validRecords = collectValidatedRecords(opts, stale);
  if (validRecords.length === 0) return { acceptedBlockers: [...input.acceptedBlockers], needsEvidence: [...input.needsEvidence], nonBlocking: [...input.nonBlocking], suppressed, stale_invalidations: stale };
  const byFile = new Map<string, DismissalRecord[]>();
  for (const rec of validRecords) { const list = byFile.get(rec.file_path) ?? []; list.push(rec); byFile.set(rec.file_path, list); }
  for (const list of byFile.values()) list.sort((a, b) => (parseStrictIso8601Ms(b.created_at) ?? 0) - (parseStrictIso8601Ms(a.created_at) ?? 0));
  const repoRoot = opts.repoRoot ?? process.cwd();
  const readFile = opts.readFile ?? defaultSafeRepoReader(repoRoot);
  let baseLoaded = false, baseVal: DiffState | null = null;
  const getBaseDiff = (): DiffState | null => {
    if (!baseLoaded) { baseLoaded = true; baseVal = opts.diffText !== undefined ? { ok: true, ...parseUnifiedDiff(opts.diffText) } : opts.diffBase !== undefined ? loadRepoDiff(repoRoot, opts.diffBase) : null; }
    return baseVal;
  };
  const cache = new Map<string, CachedFileInfo | null>();
  const getFileInfo = (filePath: string) => {
    if (cache.has(filePath)) return cache.get(filePath)!;
    const source = readFile(filePath);
    if (source === null) { cache.set(filePath, null); return null; }
    const info: CachedFileInfo = { source, lines: normalizeLineEndings(source).split('\n'), symbols: indexFileSymbols(filePath, source, opts.pythonBin) };
    cache.set(filePath, info);
    return info;
  };
  const ctx: EvalContext = { byFile, nowMs: resolveNowMs(opts.now), repoRoot, getBaseDiff, commitDiffCache: new Map(), getFileInfo, suppressed, stale };
  return {
    acceptedBlockers: filterFindingsBucket(input.acceptedBlockers, ctx),
    needsEvidence: filterFindingsBucket(input.needsEvidence, ctx),
    nonBlocking: filterFindingsBucket(input.nonBlocking, ctx),
    suppressed, stale_invalidations: stale,
  };
}
