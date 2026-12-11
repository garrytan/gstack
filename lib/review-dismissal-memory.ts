import { parse as babelParse, type ParserPlugin } from '@babel/parser';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CanonicalFinding } from './review-precision';
import { spawnSync } from './spawn-sync';
import { resolveStateRoot, type StateRootEnv } from './state-root';

export const DISMISSAL_SCHEMA_VERSION = 2;
export const DEFAULT_DISMISSAL_TTL_DAYS = 90;

export type DismissalRefusalReason =
  | 'invalid_record' | 'expired' | 'unsupported_language' | 'source_unavailable'
  | 'invalid_anchor_line' | 'ast_parse_failed' | 'no_enclosing_symbol'
  | 'symbol_name_mismatch' | 'symbol_body_changed' | 'anchor_quote_changed'
  | 'caller_modified' | 'anonymous_symbol_with_diff' | 'diff_unavailable';

export interface DismissalRecord {
  schema_version: 2; id: string; file_path: string; enclosing_symbol_name: string;
  enclosing_symbol_body_sha256: string; anchor_line_quote_sha256: string;
  anchor_line?: number; symbol_relative_line?: number;
  created_at: string; expires_after_days: number; reason?: string;
}

export interface EnclosingSymbol {
  name: string; startLine: number; endLine: number; bodySha256: string; anonymous: boolean;
}

export interface SuppressedFinding {
  finding: CanonicalFinding; dismissal_id: string; reason?: string;
  matched_symbol: string; line_shift_delta: number;
}

export interface StaleInvalidation {
  finding_path: string; finding_line: number; dismissal_id?: string;
  reason: DismissalRefusalReason; detail: string;
}

export interface DismissalMemoryOptions {
  repoRoot?: string; readFile?: (relativePath: string) => string | null;
  dismissals?: DismissalRecord[]; dismissalPath?: string;
  diffBase?: string; diffText?: string; now?: Date | string | number; pythonBin?: string;
}

export interface DismissalFilterInput {
  acceptedBlockers: CanonicalFinding[]; needsEvidence: CanonicalFinding[]; nonBlocking: CanonicalFinding[];
}

export interface DismissalFilterOutcome extends DismissalFilterInput {
  suppressed: SuppressedFinding[]; stale_invalidations: StaleInvalidation[];
}

export interface CreateDismissalInput {
  repoRoot?: string; readFile?: (relativePath: string) => string | null;
  filePath: string; line: number; reason?: string; expiresAfterDays?: number;
  now?: Date | string | number; id?: string; pythonBin?: string;
}

interface AstNode {
  type: string; start?: number | null; end?: number | null;
  loc?: { start: { line: number }; end: { line: number } } | null;
  [key: string]: unknown;
}

interface DiffHunkLine { filePath: string; newLine: number | null; kind: '+' | '-' | ' '; text: string }
type DiffState = { ok: true; lines: DiffHunkLine[]; hasModifications: boolean } | { ok: false; detail: string };

const MS_PER_DAY = 86_400_000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SAFE_RELATIVE_PATH_RE = /^(?![\\/])(?![A-Za-z]:)[^\x00\r\n]+$/;
const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const ISO_8601_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const JSTS_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const TSX_EXT_RE = /\.tsx$/i;
const TS_EXT_RE = /\.(?:[cm]?ts)$/i;
const PY_EXT_RE = /\.py$/i;
const MAX_UNTRACKED_DIFF_BYTES = 4 * 1024 * 1024;
const PYTHON_TIMEOUT_MS = 5_000;
const UNWRAP_TYPES = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSTypeAssertion', 'ParenthesizedExpression', 'AwaitExpression']);
const FACTORY_TYPES = new Set(['CallExpression', 'OptionalCallExpression', 'NewExpression', 'TaggedTemplateExpression']);

const PYTHON_AST_SCRIPT = [
  'import ast, json, sys',
  'try: tree = ast.parse(sys.stdin.read())',
  'except SyntaxError as e: sys.stderr.write(str(e)); sys.exit(1)',
  'def has_lam(n):',
  ' if isinstance(n, ast.Lambda): return True',
  ' if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)): return False',
  ' return any(has_lam(c) for c in ast.iter_child_nodes(n))',
  'def decs(n):',
  ' d = getattr(n, "decorator_list", None) or []',
  ' return [min(x.lineno for x in d), max(getattr(x, "end_lineno", x.lineno) or x.lineno for x in d)] if d else None',
  'out = []',
  'def walk(stmts, pfx=None, cdec=None):',
  ' for n in stmts:',
  '  if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):',
  '   d = getattr(n, "decorator_list", None) or []',
  '   s, e = min([n.lineno] + [x.lineno for x in d]), getattr(n, "end_lineno", None)',
  '   if e is None: sys.exit(1)',
  '   out.append({"name": f"{pfx}.{n.name}" if pfx else n.name, "startLine": s, "endLine": e, "anonymous": False, "classDecLines": cdec})',
  '  elif isinstance(n, ast.ClassDef):',
  '   walk(n.body, f"{pfx}.{n.name}" if pfx else n.name, decs(n))',
  '  elif isinstance(n, (ast.Assign, ast.AnnAssign)) and n.value is not None and has_lam(n.value):',
  '   t = n.target if isinstance(n, ast.AnnAssign) else (n.targets[0] if len(n.targets) == 1 else None)',
  '   if isinstance(t, ast.Name) and getattr(n, "end_lineno", None) is not None:',
  '    out.append({"name": f"{pfx}.{t.id}" if pfx else t.id, "startLine": n.lineno, "endLine": n.end_lineno, "anonymous": False, "classDecLines": cdec})',
  '  elif isinstance(n, ast.Expr) and isinstance(n.value, ast.Call) and has_lam(n.value) and getattr(n, "end_lineno", None) is not None:',
  '   c = ast.unparse(n.value.func) if hasattr(ast, "unparse") else "call"',
  '   out.append({"name": f"{pfx}.{c}<anonymous>" if pfx else f"{c}<anonymous>", "startLine": n.lineno, "endLine": n.end_lineno, "anonymous": True, "classDecLines": cdec})',
  'walk(tree.body)',
  'sys.stdout.write(json.dumps({"symbols": out}))',
].join('\n');

export const sha256Hex = (text: string): string => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
export const normalizeLineEndings = (text: string): string => text.replace(/\r\n?/g, '\n');
export const normalizeAnchorLine = (line: string): string => line.replace(/\r$/, '').trim().replace(/[ \t]+/g, ' ');
export const hashAnchorLineQuote = (line: string): string | null => { const n = normalizeAnchorLine(line); return n ? sha256Hex(n) : null; };

export function normalizeDismissalPath(raw: string): string | null {
  const cleaned = raw.trim().replace(/^\.\//, '').replace(/\\/g, '/');
  if (!cleaned || !SAFE_RELATIVE_PATH_RE.test(cleaned)) return null;
  const parts = cleaned.split('/');
  return parts.some((p) => p === '' || p === '.' || p === '..' || p === '.git') ? null : cleaned;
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

function resolveNowMs(now?: Date | string | number): number | null {
  if (now === undefined) return Date.now();
  if (now instanceof Date) return Number.isFinite(now.getTime()) ? now.getTime() : null;
  if (typeof now === 'number') return Number.isFinite(now) ? now : null;
  return typeof now === 'string' ? parseStrictIso8601Ms(now) : null;
}

export function extractCallerCheckIdentifiers(symbolName: string): string[] {
  const trimmed = symbolName.trim();
  if (!trimmed || trimmed.includes('<') || trimmed.includes('(') || trimmed.includes(' ')) return [];
  const parts = trimmed.split('.').filter(Boolean);
  if (parts.length === 0) return [];
  const cleanLeaf = parts[parts.length - 1]!.replace(/^(?:get|set):/, '').replace(/^#/, '');
  const out = new Set<string>();
  if (cleanLeaf === 'constructor' || cleanLeaf === '__init__') {
    const cls = parts.length >= 2 ? parts[parts.length - 2]! : '';
    if (IDENT_RE.test(cls)) out.add(cls);
    if (cleanLeaf === '__init__') out.add('__init__');
    return [...out];
  }
  if (IDENT_RE.test(cleanLeaf)) out.add(cleanLeaf);
  return [...out];
}

export const isAnonymousSymbolName = (name: string): boolean => extractCallerCheckIdentifiers(name).length === 0;

function defaultSafeRepoReader(repoRoot: string): (relativePath: string) => string | null {
  let root: string;
  try { root = fs.realpathSync(path.resolve(repoRoot)); } catch { root = path.resolve(repoRoot); }
  return (relativePath: string): string | null => {
    const normalized = normalizeDismissalPath(relativePath);
    if (!normalized) return null;
    const resolved = path.resolve(root, normalized);
    if (!resolved.startsWith(root + path.sep)) return null;
    try {
      const real = fs.realpathSync(resolved);
      return real.startsWith(root + path.sep) ? fs.readFileSync(real, 'utf8') : null;
    } catch { return null; }
  };
}

function parseJsTsAst(filePath: string, source: string): AstNode | null {
  const base: ParserPlugin[] = [];
  if (TSX_EXT_RE.test(filePath)) base.push('typescript', 'jsx');
  else if (TS_EXT_RE.test(filePath)) base.push('typescript');
  else base.push('jsx');
  for (const plugins of [[...base, 'decorators-legacy'], [...base, 'decorators', 'decoratorAutoAccessors']] as ParserPlugin[][]) {
    try {
      return babelParse(source, { sourceType: 'unambiguous', allowAwaitOutsideFunction: true, allowUndeclaredExports: true, errorRecovery: false, plugins }).program as unknown as AstNode;
    } catch { /* retry stage-3 decorators before failing closed */ }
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

function containsCallableInExpr(node: unknown, depth = 0): boolean {
  if (!node || typeof node !== 'object' || depth > 24) return false;
  if (Array.isArray(node)) return node.some((item) => containsCallableInExpr(item, depth + 1));
  const ast = node as AstNode;
  if (ast.type === 'ArrowFunctionExpression' || ast.type === 'FunctionExpression' || ast.type === 'ObjectMethod') return true;
  if (ast.type === 'ClassDeclaration' || ast.type === 'ClassExpression' || ast.type === 'FunctionDeclaration') return false;
  for (const [k, v] of Object.entries(ast)) {
    if (k === 'loc' || k === 'start' || k === 'end' || k.endsWith('Comments')) continue;
    if (v && typeof v === 'object' && containsCallableInExpr(v, depth + 1)) return true;
  }
  return false;
}

function nodeKeyName(key: AstNode | null | undefined, computed: boolean): string | null {
  if (!key || computed) return null;
  if (key.type === 'Identifier' && typeof key.name === 'string') return key.name;
  if (key.type === 'PrivateName') {
    const id = key.id as AstNode | undefined;
    return id && typeof id.name === 'string' ? `#${id.name}` : null;
  }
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
  for (const node of nodes) {
    for (const d of Array.isArray(node?.decorators) ? (node.decorators as AstNode[]) : []) {
      if (typeof d.start === 'number' && typeof d.end === 'number') parts.push(source.slice(d.start, d.end));
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

function pushSpanSymbol(out: EnclosingSymbol[], source: string, node: AstNode, name: string, anonymous: boolean, extraPrefix?: string): void {
  if (typeof node.start !== 'number' || typeof node.end !== 'number' || !node.loc) return;
  let start = node.start;
  let startLine = node.loc.start.line;
  for (const d of Array.isArray(node.decorators) ? (node.decorators as AstNode[]) : []) {
    if (typeof d.start === 'number' && d.start < start) start = d.start;
    if (d.loc && d.loc.start.line < startLine) startLine = d.loc.start.line;
  }
  const rawSlice = normalizeLineEndings(source.slice(start, node.end));
  const payload = extraPrefix ? `${normalizeLineEndings(extraPrefix)}\n${rawSlice}` : rawSlice;
  out.push({ name, startLine, endLine: node.loc.end.line, bodySha256: sha256Hex(payload), anonymous });
}

function indexClassBody(out: EnclosingSymbol[], source: string, cls: AstNode, fallbackName: string | null, prefix: string | null, exportNode?: AstNode): void {
  const ownName = (cls.id as AstNode | undefined)?.name;
  const className = joinPrefix(prefix, typeof ownName === 'string' ? ownName : fallbackName ?? '<anonymous-class>');
  const clsDec = decoratorsSlice(source, exportNode, cls);
  const body = (cls.body as AstNode | undefined)?.body;
  if (!Array.isArray(body)) return;
  for (const member of body as AstNode[]) {
    if (member.type === 'ClassMethod' || member.type === 'ClassPrivateMethod') {
      const key = nodeKeyName(member.key as AstNode | undefined, Boolean(member.computed));
      const kind = typeof member.kind === 'string' ? member.kind : 'method';
      const suffix = kind === 'constructor' ? 'constructor' : key ? (kind === 'get' || kind === 'set' ? `${kind}:${key}` : key) : '<computed>';
      pushSpanSymbol(out, source, member, `${className}.${suffix}`, !key && kind !== 'constructor', clsDec);
    } else if (member.type === 'ClassProperty' || member.type === 'ClassPrivateProperty' || member.type === 'ClassAccessorProperty') {
      const key = nodeKeyName(member.key as AstNode | undefined, Boolean(member.computed));
      const val = unwrapExpr(member.value as AstNode | undefined);
      if (!val) continue;
      if (isDirectCallable(val) || isFactoryCall(val)) pushSpanSymbol(out, source, member, `${className}.${key ?? '<computed>'}`, !key, clsDec);
      else if (val.type === 'ObjectExpression') indexObjectExpr(out, source, val, key ? `${className}.${key}` : className, clsDec);
    } else if (member.type === 'StaticBlock') {
      pushSpanSymbol(out, source, member, `${className}.<static>`, true, clsDec);
    }
  }
}

function indexObjectExpr(out: EnclosingSymbol[], source: string, obj: AstNode, prefix: string | null, extraPrefix?: string): void {
  if (!Array.isArray(obj.properties)) return;
  for (const prop of obj.properties as AstNode[]) {
    const key = nodeKeyName(prop.key as AstNode | undefined, Boolean(prop.computed));
    if (prop.type === 'ObjectMethod') {
      const kind = typeof prop.kind === 'string' ? prop.kind : 'method';
      const part = key ? (kind === 'get' || kind === 'set' ? `${kind}:${key}` : key) : '<computed>';
      pushSpanSymbol(out, source, prop, joinPrefix(prefix, part), !key, extraPrefix);
    } else if (prop.type === 'ObjectProperty') {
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
  const named = args.map((a) => unwrapExpr(a)).filter((u): u is AstNode => u?.type === 'FunctionExpression' && typeof (u.id as AstNode | undefined)?.name === 'string' && IDENT_RE.test(String((u.id as AstNode).name)));
  if (named.length === 1) return { name: joinPrefix(prefix, String((named[0]!.id as AstNode).name)), anonymous: false };
  const callee = exprChainLabel(call.callee as AstNode | undefined) ?? 'call';
  const firstLit = args[0]?.type === 'StringLiteral' && typeof args[0].value === 'string' ? args[0].value : null;
  return { name: joinPrefix(prefix, firstLit ? `${callee}(${JSON.stringify(firstLit)})<anonymous>` : `${callee}<anonymous>`), anonymous: true };
}

function indexCallbackCall(out: EnclosingSymbol[], source: string, call: AstNode, prefix: string | null): void {
  const callee = call.callee as AstNode | undefined;
  const args = Array.isArray(call.arguments) ? (call.arguments as AstNode[]) : [];
  const argsHaveCallable = args.some((a) => containsCallableInExpr(a));
  const innerObj = callee && (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') ? unwrapExpr(callee.object as AstNode | undefined) : null;
  if (innerObj && isFactoryCall(innerObj)) {
    indexCallbackCall(out, source, innerObj, prefix);
    if (argsHaveCallable && typeof call.end === 'number' && call.loc) {
      const prop = callee!.property as AstNode | undefined;
      const start = typeof prop?.start === 'number' ? prop.start : call.start;
      const startLine = prop?.loc?.start.line ?? call.loc.start.line;
      if (typeof start === 'number') {
        const { name, anonymous } = callbackCallLabel(call, prefix);
        out.push({ name, startLine, endLine: call.loc.end.line, bodySha256: sha256Hex(normalizeLineEndings(source.slice(start, call.end))), anonymous });
      }
    }
    return;
  }
  if (!argsHaveCallable) return;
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
      const fnId = init.type === 'FunctionExpression' ? ((init.id as AstNode | undefined)?.name as string | undefined) : undefined;
      pushSpanSymbol(out, source, decls.length === 1 ? wrapNode : item, joinPrefix(prefix, varName ?? fnId ?? '<anonymous>'), !varName && !fnId);
    } else if (init.type === 'ClassExpression') indexClassBody(out, source, init, varName, prefix);
    else if (init.type === 'ObjectExpression') indexObjectExpr(out, source, init, varName ? joinPrefix(prefix, varName) : prefix);
  }
}

function indexTsModule(out: EnclosingSymbol[], source: string, mod: AstNode, prefix: string | null): void {
  const id = mod.id as AstNode | undefined;
  const nextPrefix = id?.type === 'Identifier' && typeof id.name === 'string' ? joinPrefix(prefix, id.name) : prefix;
  const body = mod.body as AstNode | undefined;
  if (body?.type === 'TSModuleBlock' && Array.isArray(body.body)) indexStatementList(out, source, body.body as AstNode[], nextPrefix);
  else if (body?.type === 'TSModuleDeclaration') indexTsModule(out, source, body, nextPrefix);
}

function indexExpressionStatement(out: EnclosingSymbol[], source: string, stmt: AstNode, prefix: string | null): void {
  const expr = unwrapExpr(stmt.expression as AstNode | undefined);
  if (!expr) return;
  if (expr.type === 'AssignmentExpression') {
    const leftLabel = exprChainLabel(expr.left as AstNode | undefined);
    const right = unwrapExpr(expr.right as AstNode | undefined);
    if (!right) return;
    if (leftLabel === 'module.exports') {
      if (right.type === 'ObjectExpression') indexObjectExpr(out, source, right, prefix);
      else if (right.type === 'ClassExpression') indexClassBody(out, source, right, null, prefix);
      else if (isDirectCallable(right) || isFactoryCall(right)) {
        const fnId = right.type === 'FunctionExpression' ? ((right.id as AstNode | undefined)?.name as string | undefined) : undefined;
        pushSpanSymbol(out, source, stmt, fnId ?? '<default>', !fnId);
      }
      return;
    }
    const cleanLeft = leftLabel?.replace(/^(?:module\.)?exports\./, '') ?? null;
    if (cleanLeft && (isDirectCallable(right) || isFactoryCall(right))) pushSpanSymbol(out, source, stmt, joinPrefix(prefix, cleanLeft), false);
    else if (cleanLeft && right.type === 'ObjectExpression') indexObjectExpr(out, source, right, joinPrefix(prefix, cleanLeft));
    return;
  }
  if (isFactoryCall(expr)) indexCallbackCall(out, source, expr, prefix);
}

function indexStatementList(out: EnclosingSymbol[], source: string, stmts: AstNode[], prefix: string | null): void {
  for (const stmt of stmts) {
    if (stmt.type === 'FunctionDeclaration') {
      const id = (stmt.id as AstNode | undefined)?.name;
      pushSpanSymbol(out, source, stmt, typeof id === 'string' ? joinPrefix(prefix, id) : '<default>', typeof id !== 'string');
    } else if (stmt.type === 'ClassDeclaration') indexClassBody(out, source, stmt, null, prefix);
    else if (stmt.type === 'VariableDeclaration') indexVariableDeclaration(out, source, stmt, stmt, prefix);
    else if (stmt.type === 'ExportNamedDeclaration') {
      const inner = stmt.declaration as AstNode | undefined;
      if (!inner) continue;
      if (inner.type === 'FunctionDeclaration') {
        const id = (inner.id as AstNode | undefined)?.name;
        pushSpanSymbol(out, source, stmt, typeof id === 'string' ? joinPrefix(prefix, id) : '<default>', typeof id !== 'string');
      } else if (inner.type === 'VariableDeclaration') indexVariableDeclaration(out, source, inner, stmt, prefix);
      else if (inner.type === 'ClassDeclaration') indexClassBody(out, source, inner, null, prefix, stmt);
      else if (inner.type === 'TSModuleDeclaration') indexTsModule(out, source, inner, prefix);
    } else if (stmt.type === 'ExportDefaultDeclaration') {
      const inner = unwrapExpr(stmt.declaration as AstNode | undefined);
      if (!inner) continue;
      if (inner.type === 'FunctionDeclaration' || isDirectCallable(inner) || isFactoryCall(inner)) {
        const id = (inner.id as AstNode | undefined)?.name;
        pushSpanSymbol(out, source, stmt, typeof id === 'string' ? joinPrefix(prefix, id) : '<default>', typeof id !== 'string');
      } else if (inner.type === 'ClassDeclaration' || inner.type === 'ClassExpression') indexClassBody(out, source, inner, '<default-class>', prefix, stmt);
      else if (inner.type === 'ObjectExpression') indexObjectExpr(out, source, inner, prefix ?? 'default');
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
  const lines = normalized.split('\n');
  const symbols: EnclosingSymbol[] = [];
  for (const s of parsed.symbols) {
    if (typeof s.name !== 'string' || !Number.isInteger(s.startLine) || !Number.isInteger(s.endLine) || s.startLine < 1 || s.endLine < s.startLine || s.endLine > lines.length) {
      return { ok: false, reason: 'ast_parse_failed' };
    }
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
  for (const sym of symbols) {
    if (line >= sym.startLine && line <= sym.endLine && (!best || sym.endLine - sym.startLine < best.endLine - best.startLine)) best = sym;
  }
  return best;
}

export function findEnclosingSymbol(filePath: string, source: string, line: number, pythonBin?: string): { ok: true; symbol: EnclosingSymbol } | { ok: false; reason: 'unsupported_language' | 'invalid_anchor_line' | 'ast_parse_failed' | 'no_enclosing_symbol' } {
  const lines = normalizeLineEndings(source).split('\n');
  if (!Number.isInteger(line) || line < 1 || line > lines.length) return { ok: false, reason: 'invalid_anchor_line' };
  const indexed = indexFileSymbols(filePath, source, pythonBin);
  if (!indexed.ok) return indexed;
  const best = selectNarrowestSymbol(indexed.symbols, line);
  return best ? { ok: true, symbol: best } : { ok: false, reason: 'no_enclosing_symbol' };
}

export function parseUnifiedDiff(diffText: string): { lines: DiffHunkLine[]; hasModifications: boolean } {
  const out: DiffHunkLine[] = [];
  let hasModifications = false;
  let currentFile: string | null = null;
  let oldFile: string | null = null;
  let inHunk = false;
  let newLine = 0;
  for (const rawLine of normalizeLineEndings(diffText).split('\n')) {
    if (rawLine.startsWith('diff --git ')) {
      inHunk = false;
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(rawLine);
      oldFile = m ? normalizeDismissalPath(m[1]!) : null;
      currentFile = m ? normalizeDismissalPath(m[2]!) : null;
    } else if (rawLine.startsWith('--- ')) {
      inHunk = false;
      const raw = rawLine.slice(4).split('\t')[0]!.trim().replace(/^a\//, '');
      oldFile = raw === '/dev/null' ? null : normalizeDismissalPath(raw);
    } else if (rawLine.startsWith('+++ ')) {
      inHunk = false;
      const raw = rawLine.slice(4).split('\t')[0]!.trim().replace(/^b\//, '');
      currentFile = raw === '/dev/null' ? oldFile : normalizeDismissalPath(raw);
    } else {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine);
      if (hunk) { inHunk = true; newLine = Number(hunk[1]); continue; }
      if (!inHunk || !currentFile) continue;
      if (rawLine.startsWith('+')) { hasModifications = true; out.push({ filePath: currentFile, newLine, kind: '+', text: rawLine.slice(1) }); newLine++; }
      else if (rawLine.startsWith('-')) { hasModifications = true; out.push({ filePath: currentFile, newLine, kind: '-', text: rawLine.slice(1) }); }
      else if (rawLine.startsWith(' ')) { out.push({ filePath: currentFile, newLine, kind: ' ', text: rawLine.slice(1) }); newLine++; }
    }
  }
  return { lines: out, hasModifications };
}

function loadRepoDiff(repoRoot: string, diffBase: string): DiffState {
  const trimmed = diffBase.trim();
  if (!trimmed || trimmed.startsWith('-')) return { ok: false, detail: `invalid diff-base revision: ${JSON.stringify(diffBase)}` };
  const gitOpts = { cwd: repoRoot, encoding: 'utf8' as const, timeout: 15_000, maxBuffer: 16 * 1024 * 1024 };
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], gitOpts);
  if (top.error || top.status !== 0 || !top.stdout.trim()) return { ok: false, detail: 'git rev-parse --show-toplevel failed' };
  const topLevel = top.stdout.trim();
  const rev = spawnSync('git', ['rev-parse', '--verify', `${trimmed}^{commit}`], { ...gitOpts, cwd: topLevel });
  if (rev.error || rev.status !== 0 || !rev.stdout.trim()) return { ok: false, detail: `unable to resolve diff-base ${trimmed}` };
  const diff = spawnSync('git', ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--unified=3', '--no-color', rev.stdout.trim(), '--'], { cwd: topLevel, encoding: 'utf8', timeout: 30_000, maxBuffer: 32 * 1024 * 1024 });
  if (diff.error || diff.status !== 0) return { ok: false, detail: `git diff failed for ${trimmed}` };
  const parsed = parseUnifiedDiff(diff.stdout);
  const untracked = spawnSync('git', ['-c', 'core.quotePath=false', 'ls-files', '-z', '--others', '--exclude-standard'], { ...gitOpts, cwd: topLevel });
  if (untracked.error || untracked.status !== 0) return { ok: false, detail: 'git ls-files --others failed' };
  for (const rel of untracked.stdout.split('\0')) {
    const norm = rel ? normalizeDismissalPath(rel) : null;
    if (!norm) continue;
    try {
      const st = fs.lstatSync(path.join(topLevel, rel));
      if (!st.isFile()) continue;
      if (st.size > MAX_UNTRACKED_DIFF_BYTES) return { ok: false, detail: `untracked file exceeds diff scan cap: ${norm}` };
      const buf = fs.readFileSync(path.join(topLevel, rel));
      if (buf.subarray(0, 1024).includes(0)) continue;
      const fileLines = normalizeLineEndings(buf.toString('utf8')).split('\n');
      for (let i = 0; i < fileLines.length; i++) parsed.lines.push({ filePath: norm, newLine: i + 1, kind: '+', text: fileLines[i]! });
      if (fileLines.length > 0) parsed.hasModifications = true;
    } catch { return { ok: false, detail: `unable to read untracked file: ${norm}` }; }
  }
  return { ok: true, lines: parsed.lines, hasModifications: parsed.hasModifications };
}

function checkCallerModified(record: DismissalRecord, headSymbol: EnclosingSymbol, diffState: DiffState | null): { ok: true } | { ok: false; reason: 'diff_unavailable' | 'anonymous_symbol_with_diff' | 'caller_modified'; detail: string } {
  if (!diffState) return { ok: true };
  if (!diffState.ok) return { ok: false, reason: 'diff_unavailable', detail: diffState.detail };
  if (!diffState.hasModifications) return { ok: true };
  const idents = headSymbol.anonymous ? [] : extractCallerCheckIdentifiers(record.enclosing_symbol_name);
  if (idents.length === 0) return { ok: false, reason: 'anonymous_symbol_with_diff', detail: `anonymous symbol "${record.enclosing_symbol_name}" cannot be verified against a non-empty diff` };
  const patterns = idents.map((id) => ({ id, re: new RegExp(`(?<![A-Za-z0-9_$])${id.replace(/[.*+?^$()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_$])`) }));
  for (const h of diffState.lines) {
    if (h.kind === ' ' && h.filePath === record.file_path && h.newLine !== null && h.newLine >= headSymbol.startLine && h.newLine <= headSymbol.endLine) continue;
    for (const { id, re } of patterns) {
      if (re.test(h.text)) return { ok: false, reason: 'caller_modified', detail: `symbol "${id}" referenced in modified diff hunk at ${h.filePath}:${h.newLine ?? '?'}` };
    }
  }
  return { ok: true };
}

function pickAliasedString(obj: Record<string, unknown>, canonical: string, alias: string): { ok: true; value: string } | { ok: false; detail: string } {
  const hasC = Object.prototype.hasOwnProperty.call(obj, canonical) && obj[canonical] !== undefined;
  const hasA = Object.prototype.hasOwnProperty.call(obj, alias) && obj[alias] !== undefined;
  if (!hasC && !hasA) return { ok: false, detail: `missing ${canonical}` };
  if (hasC && typeof obj[canonical] !== 'string') return { ok: false, detail: `${canonical} must be a string` };
  if (hasA && typeof obj[alias] !== 'string') return { ok: false, detail: `${alias} must be a string` };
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
  if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0) return { ok: false, id: idHint, detail: 'expires_after_days must be a positive finite number' };
  if (obj.anchor_line !== undefined && (!Number.isInteger(obj.anchor_line) || (obj.anchor_line as number) < 1)) return { ok: false, id: idHint, detail: 'anchor_line must be a positive integer' };
  if (obj.symbol_relative_line !== undefined && (!Number.isInteger(obj.symbol_relative_line) || (obj.symbol_relative_line as number) < 0)) return { ok: false, id: idHint, detail: 'symbol_relative_line must be a non-negative integer' };
  if (obj.reason !== undefined && typeof obj.reason !== 'string') return { ok: false, id: idHint, detail: 'reason must be a string' };
  const id = idHint ?? `dism_${sha256Hex(`${filePath}:${symName.value.trim()}:${bodyHash}:${quoteHash.value.trim()}`).slice(0, 12)}`;
  return { ok: true, record: { schema_version: DISMISSAL_SCHEMA_VERSION, id, file_path: filePath, enclosing_symbol_name: symName.value.trim(), enclosing_symbol_body_sha256: bodyHash, anchor_line_quote_sha256: quoteHash.value.trim(), anchor_line: obj.anchor_line as number | undefined, symbol_relative_line: obj.symbol_relative_line as number | undefined, created_at: created.value.trim(), expires_after_days: ttl, reason: typeof obj.reason === 'string' && obj.reason.trim() ? obj.reason.trim() : undefined } };
}

export function defaultDismissalStorePath(repoRoot: string, env: StateRootEnv = process.env): string {
  const abs = path.resolve(repoRoot);
  let canonical = abs;
  try { canonical = fs.realpathSync(abs); } catch { /* repoRoot may not exist yet */ }
  const common = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: canonical, encoding: 'utf8', timeout: 5_000 });
  let keySource = canonical;
  if (!common.error && common.status === 0 && common.stdout.trim()) {
    const resolvedGit = path.resolve(canonical, common.stdout.trim());
    try { keySource = fs.realpathSync(resolvedGit); } catch { keySource = resolvedGit; }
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
  const records: DismissalRecord[] = [];
  const invalid: Array<{ line: number; id?: string; detail: string }> = [];
  const lines = normalizeLineEndings(raw).split('\n');
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch (err) { invalid.push({ line: i + 1, detail: `malformed JSON: ${err instanceof Error ? err.message : String(err)}` }); continue; }
    const checked = validateDismissalRecord(parsed);
    if (checked.ok) records.push(checked.record);
    else invalid.push({ line: i + 1, id: checked.id, detail: checked.detail });
  }
  return { records, invalid };
}

export function createDismissalRecord(input: CreateDismissalInput): DismissalRecord {
  const filePath = normalizeDismissalPath(input.filePath);
  if (!filePath) throw new Error(`invalid repo-relative file_path: ${input.filePath}`);
  if (!Number.isInteger(input.line) || input.line < 1) throw new Error(`invalid 1-based line number: ${String(input.line)}`);
  const ttl = input.expiresAfterDays ?? DEFAULT_DISMISSAL_TTL_DAYS;
  if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0) throw new Error(`expires_after_days must be a positive finite number: ${String(ttl)}`);
  const nowMs = resolveNowMs(input.now);
  if (nowMs === null) throw new Error('invalid created_at timestamp');
  const source = (input.readFile ?? defaultSafeRepoReader(input.repoRoot ?? process.cwd()))(filePath);
  if (source === null) throw new Error(`unable to read source file: ${filePath}`);
  const symRes = findEnclosingSymbol(filePath, source, input.line, input.pythonBin);
  if (!symRes.ok) throw new Error(`cannot dismiss ${filePath}:${input.line}: ${symRes.reason}`);
  const anchorHash = hashAnchorLineQuote(normalizeLineEndings(source).split('\n')[input.line - 1] ?? '');
  if (!anchorHash) throw new Error(`cannot dismiss blank anchor line at ${filePath}:${input.line}`);
  const createdAt = new Date(nowMs).toISOString();
  const id = input.id?.trim() || `dism_${sha256Hex(`${filePath}:${symRes.symbol.name}:${symRes.symbol.bodySha256}:${anchorHash}:${createdAt}`).slice(0, 12)}`;
  return { schema_version: DISMISSAL_SCHEMA_VERSION, id, file_path: filePath, enclosing_symbol_name: symRes.symbol.name, enclosing_symbol_body_sha256: symRes.symbol.bodySha256, anchor_line_quote_sha256: anchorHash, anchor_line: input.line, symbol_relative_line: input.line - symRes.symbol.startLine, created_at: createdAt, expires_after_days: ttl, reason: input.reason?.trim() ? input.reason.trim() : undefined };
}

export function appendDismissalRecord(storePath: string, record: DismissalRecord): void {
  const checked = validateDismissalRecord(record);
  if (!checked.ok) throw new Error(`invalid dismissal record: ${checked.detail}`);
  fs.mkdirSync(path.dirname(storePath), { recursive: true, mode: 0o700 });
  try {
    const st = fs.lstatSync(storePath);
    if (!st.isFile() || st.isSymbolicLink()) throw new Error(`refusing to write non-regular or symlink dismissal store: ${storePath}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  fs.appendFileSync(storePath, JSON.stringify(checked.record) + '\n', { encoding: 'utf8', mode: 0o600 });
}

function findingQuoteMatchesLine(quote: string, sourceLine: string, expectedHash: string, requireExactHash: boolean): boolean {
  const trimmed = quote.trim();
  if (!trimmed) return !requireExactHash;
  const normSource = normalizeAnchorLine(sourceLine);
  for (const ql of normalizeLineEndings(trimmed).split('\n').map((l) => l.replace(/^\s*[+-](?=\s|\S)/, '').trim()).filter(Boolean)) {
    const qHash = hashAnchorLineQuote(ql);
    if (qHash && qHash === expectedHash) return true;
    if (!requireExactHash) {
      const normQ = normalizeAnchorLine(ql);
      if (normQ.length >= 4 && normSource.includes(normQ)) return true;
    }
  }
  return false;
}

function evaluateRecordAgainstFinding(record: DismissalRecord, finding: CanonicalFinding, headSymbol: EnclosingSymbol, sourceLines: string[], nowMs: number, diffState: DiffState | null): { matched: true; lineShiftDelta: number } | { matched: false; relevant: boolean; reason: DismissalRefusalReason; detail: string } {
  const createdMs = parseStrictIso8601Ms(record.created_at);
  const symbolMatches = headSymbol.name === record.enclosing_symbol_name;
  const quoteMatchesHere = hashAnchorLineQuote(sourceLines[finding.line - 1] ?? '') === record.anchor_line_quote_sha256;
  const relevant = symbolMatches || quoteMatchesHere;
  if (createdMs === null || nowMs > createdMs + record.expires_after_days * MS_PER_DAY) {
    return { matched: false, relevant, reason: 'expired', detail: `dismissal ${record.id} expired (created ${record.created_at}, ttl ${record.expires_after_days}d)` };
  }
  if (!symbolMatches) return { matched: false, relevant: quoteMatchesHere, reason: 'symbol_name_mismatch', detail: `enclosing symbol changed from "${record.enclosing_symbol_name}" to "${headSymbol.name}"` };
  if (headSymbol.bodySha256 !== record.enclosing_symbol_body_sha256) return { matched: false, relevant: true, reason: 'symbol_body_changed', detail: `enclosing symbol "${headSymbol.name}" body SHA-256 changed` };
  const targetLine = record.symbol_relative_line !== undefined ? headSymbol.startLine + record.symbol_relative_line : finding.line;
  if (targetLine < headSymbol.startLine || targetLine > headSymbol.endLine || targetLine < 1 || targetLine > sourceLines.length) {
    return { matched: false, relevant: true, reason: 'anchor_quote_changed', detail: `expected anchor line ${targetLine} outside symbol bounds` };
  }
  const targetSourceLine = sourceLines[targetLine - 1] ?? '';
  if (hashAnchorLineQuote(targetSourceLine) !== record.anchor_line_quote_sha256) {
    return { matched: false, relevant: true, reason: 'anchor_quote_changed', detail: `anchor line quote SHA-256 mismatch at line ${targetLine}` };
  }
  const delta = Math.abs(finding.line - targetLine);
  if (delta > 2 || !findingQuoteMatchesLine(finding.quote, targetSourceLine, record.anchor_line_quote_sha256, delta > 0)) {
    return { matched: false, relevant: delta <= 2, reason: 'anchor_quote_changed', detail: `finding at line ${finding.line} does not match dismissed anchor line ${targetLine}` };
  }
  const caller = checkCallerModified(record, headSymbol, diffState);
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
  if (opts.dismissals !== undefined) {
    for (const raw of opts.dismissals) {
      const checked = validateDismissalRecord(raw);
      if (checked.ok) valid.push(checked.record);
      else stale.push({ finding_path: typeof raw?.file_path === 'string' ? raw.file_path : '<unknown>', finding_line: typeof raw?.anchor_line === 'number' ? raw.anchor_line : 0, dismissal_id: checked.id, reason: 'invalid_record', detail: checked.detail });
    }
  }
  return valid;
}

interface EvalContext {
  byFile: Map<string, DismissalRecord[]>; nowMs: number | null; diffState: DiffState | null;
  getFileInfo: (filePath: string) => { lines: string[]; symbols: ReturnType<typeof indexFileSymbols> } | null;
  suppressed: SuppressedFinding[]; stale: StaleInvalidation[];
}

function filterFindingsBucket(findings: CanonicalFinding[], ctx: EvalContext): CanonicalFinding[] {
  const kept: CanonicalFinding[] = [];
  for (const finding of findings) {
    const normPath = normalizeDismissalPath(finding.path);
    const candidates = normPath ? ctx.byFile.get(normPath) : undefined;
    if (!normPath || !candidates || candidates.length === 0) { kept.push(finding); continue; }
    const refuse = (reason: DismissalRefusalReason, detail: string) => {
      ctx.stale.push({ finding_path: normPath, finding_line: finding.line, dismissal_id: candidates[0]!.id, reason, detail });
      kept.push(finding);
    };
    if (ctx.nowMs === null) { refuse('expired', 'invalid evaluation timestamp'); continue; }
    const info = ctx.getFileInfo(normPath);
    if (!info) { refuse('source_unavailable', `unable to read ${normPath} at HEAD`); continue; }
    if (!info.symbols.ok) { refuse(info.symbols.reason, `fail-closed: ${info.symbols.reason} for ${normPath}`); continue; }
    if (!Number.isInteger(finding.line) || finding.line < 1 || finding.line > info.lines.length) { refuse('invalid_anchor_line', `line ${finding.line} outside file bounds (1..${info.lines.length})`); continue; }
    const headSymbol = selectNarrowestSymbol(info.symbols.symbols, finding.line);
    if (!headSymbol) { refuse('no_enclosing_symbol', `no enclosing callable symbol at ${normPath}:${finding.line}`); continue; }
    let matched: SuppressedFinding | null = null;
    const refusals: StaleInvalidation[] = [];
    for (const rec of candidates) {
      const verdict = evaluateRecordAgainstFinding(rec, finding, headSymbol, info.lines, ctx.nowMs, ctx.diffState);
      if (verdict.matched) { matched = { finding, dismissal_id: rec.id, reason: rec.reason, matched_symbol: headSymbol.name, line_shift_delta: verdict.lineShiftDelta }; break; }
      if (verdict.relevant) refusals.push({ finding_path: normPath, finding_line: finding.line, dismissal_id: rec.id, reason: verdict.reason, detail: verdict.detail });
    }
    if (matched) ctx.suppressed.push(matched);
    else { ctx.stale.push(...refusals); kept.push(finding); }
  }
  return kept;
}

export function applyDismissalMemory(input: DismissalFilterInput, opts: DismissalMemoryOptions = {}): DismissalFilterOutcome {
  const suppressed: SuppressedFinding[] = [];
  const stale: StaleInvalidation[] = [];
  const validRecords = collectValidatedRecords(opts, stale);
  if (validRecords.length === 0) return { acceptedBlockers: [...input.acceptedBlockers], needsEvidence: [...input.needsEvidence], nonBlocking: [...input.nonBlocking], suppressed, stale_invalidations: stale };
  const byFile = new Map<string, DismissalRecord[]>();
  for (const rec of validRecords) {
    const list = byFile.get(rec.file_path) ?? [];
    list.push(rec);
    byFile.set(rec.file_path, list);
  }
  for (const list of byFile.values()) list.sort((a, b) => (parseStrictIso8601Ms(b.created_at) ?? 0) - (parseStrictIso8601Ms(a.created_at) ?? 0));
  const readFile = opts.readFile ?? defaultSafeRepoReader(opts.repoRoot ?? process.cwd());
  const diffState: DiffState | null = opts.diffText !== undefined
    ? { ok: true, ...parseUnifiedDiff(opts.diffText) }
    : opts.diffBase !== undefined ? loadRepoDiff(opts.repoRoot ?? process.cwd(), opts.diffBase) : null;
  const cache = new Map<string, { lines: string[]; symbols: ReturnType<typeof indexFileSymbols> } | null>();
  const getFileInfo = (filePath: string) => {
    if (cache.has(filePath)) return cache.get(filePath)!;
    const source = readFile(filePath);
    if (source === null) { cache.set(filePath, null); return null; }
    const info = { lines: normalizeLineEndings(source).split('\n'), symbols: indexFileSymbols(filePath, source, opts.pythonBin) };
    cache.set(filePath, info);
    return info;
  };
  const ctx: EvalContext = { byFile, nowMs: resolveNowMs(opts.now), diffState, getFileInfo, suppressed, stale };
  return {
    acceptedBlockers: filterFindingsBucket(input.acceptedBlockers, ctx),
    needsEvidence: filterFindingsBucket(input.needsEvidence, ctx),
    nonBlocking: filterFindingsBucket(input.nonBlocking, ctx),
    suppressed,
    stale_invalidations: stale,
  };
}
