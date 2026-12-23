/**
 * gate-review-dead-removal — fail-closed in-file deletion guard and
 * anchor-head planner/verifier parity for scoped rechecks.
 *
 * Named lib/gate-*.ts so lib/review-depth.ts GATE_PATH classifies edits here
 * as class=gate, depth=full with zero edits to lib/review-depth.ts and zero
 * review-pin drift.
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { spawnSync } from './spawn-sync';
import { collectCommit, hydrateRemoved, type Collected } from './review-collect';
import {
  classifyPath, depthOfCommitInput, isGatePath, isNarrowExcludedPath,
  SCOPED_RANGE_LINES, unconsumedData, type ClassInput, type Depth, type DiffClass,
} from './review-depth';
import { reviewExclude, type Exclusion } from './review-exclude';
import { isUnavailable, matchesAny } from './ship-policy';
import { loadPolicyAt } from './ship-policy-at';
import { readersPolicy } from './ship-policy-readers';
import { reviewPolicy } from './ship-policy-review';
import { parseRegistry } from './regen';
import { runDiffScope } from './diff-scope';
import { BIN_DIR, runScriptSync } from './script-invocation';
import { matchRisk } from './review-risk';
import { targetedClasses } from './review-targeted';

const SHA40_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i; // or a 64-hex SHA-256 id
const JS_TS_PATH_RE = /\.(?:[cm]?[jt]sx?)$/i;
const TS_ONLY_EXT_RE = /\.[cm]?ts$/i;
const TSX_EXT_RE = /\.tsx$/i;
const SENSITIVE_PATH_TOKEN_SET = new Set([
  'auth', 'authn', 'authz', 'oauth', 'session', 'security', 'secret', 'secrets',
  'token', 'tokens', 'cred', 'creds', 'credential', 'credentials',
  'money', 'billing', 'payment', 'payments', 'payout', 'charge', 'invoice', 'stripe',
  'data', 'database', 'db', 'migration', 'migrations', 'schema',
  'gate', 'gates', 'policy', 'policies', 'acl', 'rbac',
  'crypto', 'sign', 'signing', 'encrypt', 'decrypt', 'redact', 'redaction',
]);
function pathTokens(filePath: string): string[] {
  return filePath
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}
const FALLBACK_EXPORT_LINE_RE = /\bexport\b|\bmodule\s*\.\s*exports\b|\bexports\s*[.[]/;
const DEPTH_RANK: Record<Depth, number> = { light: 0, standard: 1, full: 2 };
const CLASS_RANK: Record<DiffClass, number> = { docs: 0, tests: 1, code: 2, gate: 3 };

type AstNode = Record<string, unknown> & { type: string; start?: number; end?: number };
type BabelParseFn = (code: string, opts: Record<string, unknown>) => { program: AstNode };

let cachedBabelParse: BabelParseFn | null | undefined;
function loadBabelParser(): BabelParseFn | null {
  if (cachedBabelParse !== undefined) return cachedBabelParse;
  try {
    const req = createRequire(import.meta.url);
    const mod = req('@babel/parser') as { parse?: BabelParseFn } | null;
    cachedBabelParse = typeof mod?.parse === 'function' ? mod.parse : null;
  } catch {
    cachedBabelParse = null;
  }
  return cachedBabelParse;
}

export interface ScopedDeletionGuardInput {
  paths: readonly string[];
  deleted?: readonly string[];
  added?: Readonly<Record<string, readonly string[]>>;
  removed?: Readonly<Record<string, readonly string[]>>;
  blocks?: Readonly<Record<string, ReadonlyArray<{ removed: readonly string[]; added: readonly string[] }>>>;
  beforeText?: Readonly<Record<string, string>>;
  afterText?: Readonly<Record<string, string>>;
  excluded?: ReadonlySet<string>;
  riskPaths?: readonly string[];
  root?: string | readonly string[];
}
export interface ScopedDeletionGuardResult { allowScoped: boolean; reasons: string[]; }
export interface AnchorRangePolicyInput {
  root: string; policyRef: string; ref: string; rangeBase: string; rangeHead: string;
  commit: Collected; gateTaggedPaths: ReadonlySet<string> | null; context: string;
  builtExec?: boolean; vendoredFetch?: boolean;
}
export interface AnchorRangePolicy {
  ok: boolean; riskPaths: string[]; excluded: ReadonlySet<string>;
  exclusion: Exclusion; declaresExclude: boolean; reason?: string;
}
export interface NarrowRecheckRangeInput {
  root: string; policyRef: string; ref: string; rangeBase: string; rangeHead: string;
  priorPaths: ReadonlySet<string> | null; wholeClassInput: ClassInput; stamps: ReadonlySet<string>;
  scope: Readonly<Record<string, string>>; gateTagged: number | null;
  gateTaggedPaths: ReadonlySet<string> | null; context: string;
  builtExec?: boolean; vendoredFetch?: boolean; commit?: Collected;
}
export interface NarrowRecheckRangeResult {
  ok: boolean; reasons: string[]; runtimeLines: number | null;
  riskPaths: string[]; excluded: ReadonlySet<string>; deletionGuard: ScopedDeletionGuardResult;
}
export interface NarrowRecheckManifestReader { reader?: string; role?: string; stage?: string; diff_base?: string; }
export interface NarrowRecheckManifestShape {
  version?: number; pass?: string; out?: string; ledger?: string; merged?: string;
  base?: string; diff_base?: string; next?: string; narrow_recheck?: boolean;
  voices_only?: boolean; citation?: boolean; read_only?: boolean; retired_zero_readers?: boolean;
  range_base?: string; merge_base?: string; base_sha?: string;
  bound_head?: string; bound_tree?: string;
  readers?: readonly NarrowRecheckManifestReader[];
}
export interface NarrowRecheckManifestInput {
  workdir: string; head: string; base: string; manifest: NarrowRecheckManifestShape;
  env?: NodeJS.ProcessEnv; builtExec?: boolean;
}
export interface NarrowRecheckManifestResult {
  ok: boolean; reasons: string[]; policyRef: string | null; riskPaths: string[];
  excluded: string[]; rangeRuntimeLines: number | null; deletionGuard: ScopedDeletionGuardResult;
}
export interface ScopedReuseRecordLike { out?: string; evidence_paths?: readonly string[]; }
export interface VerifiedScopedReuseManifestResult {
  ok: boolean; reason?: string; manifest?: NarrowRecheckManifestShape;
}

function gitOut(cwd: string, args: string[]): string | null {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd, encoding: 'utf8', timeout: 30_000, maxBuffer: 32 * 1024 * 1024,
  });
  return r.status === 0 ? (r.stdout ?? '') : null;
}

export function canonicalJson(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonicalJson);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) out[k] = canonicalJson((v as Record<string, unknown>)[k]);
    return out;
  }
  return v;
}

export function reviewPolicySemanticKey(root: string, commitRef: string): string | null {
  if (!SHA40_RE.test(commitRef)) return null;
  if (!gitOut(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${commitRef}^{commit}`])) return null;
  const lp = loadPolicyAt(root, commitRef, commitRef);
  if (isUnavailable(lp) || lp.errors.length > 0) return null;
  const rev = reviewPolicy(lp.policy);
  const rdr = readersPolicy(lp.policy);
  const genEntry = gitOut(root, ['ls-tree', '-z', '--end-of-options', commitRef, '--', '.gstack/generated.json']);
  if (genEntry === null) return null;
  let genOutputs: string[] = [];
  if (genEntry !== '') {
    const rawGen = gitOut(root, ['show', `${commitRef}:.gstack/generated.json`]);
    if (rawGen === null) return null;
    const parsedGen = parseRegistry(rawGen);
    if (parsedGen.errors.length > 0) return null;
    genOutputs = [...new Set(parsedGen.registry.entries.filter(x => x.command !== null).flatMap(x => x.outputs))].sort();
  }
  return JSON.stringify(canonicalJson({
    review: { panel: rev.panel, reader_model: rev.reader_model, platform: rev.platform, risk_paths: [...rev.risk_paths].sort() },
    readers: { forbid_fetch: [...rdr.forbid_fetch].sort(), forbid_paths: [...rdr.forbid_paths].sort(), brief_note: rdr.brief_note },
    review_exclude_paths: [...lp.policy.review_exclude_paths].sort(),
    review_content_patterns: [...lp.policy.review_content_patterns].sort(),
    review_vendored: lp.policy.review_vendored,
    review_built: lp.policy.review_built,
    generated_outputs: genOutputs,
  }));
}

function parseJsTsAst(filePath: string, code: string): { ok: true; program: AstNode } | { ok: false; reason: string } {
  const parse = loadBabelParser();
  if (!parse) return { ok: false, reason: 'parser_unavailable' };
  const isTsOnly = TS_ONLY_EXT_RE.test(filePath);
  const basePlugins = ['importAttributes', 'explicitResourceManagement', 'topLevelAwait'];
  if (isTsOnly || TSX_EXT_RE.test(filePath)) basePlugins.push('typescript');
  if (!isTsOnly) basePlugins.push('jsx');
  for (const dec of ['decorators-legacy', 'decorators']) {
    try {
      const ast = parse(code, {
        sourceType: 'unambiguous', allowReturnOutsideFunction: true,
        allowAwaitOutsideFunction: true, plugins: [...basePlugins, dec],
      });
      if (ast?.program && Array.isArray((ast.program as { body?: unknown }).body)) return { ok: true, program: ast.program };
    } catch { /* retry next plugin variant; fail closed if all fail */ }
  }
  return { ok: false, reason: 'parse_error' };
}

function isObjectStaticCall(node: AstNode, methods: readonly string[]): AstNode[] | null {
  if (node.type !== 'CallExpression') return null;
  const callee = node.callee as AstNode | undefined;
  if (callee?.type !== 'MemberExpression' || callee.computed) return null;
  if ((callee.object as { type?: string; name?: string } | undefined)?.name !== 'Object') return null;
  const prop = (callee.property as { type?: string; name?: string } | undefined)?.name;
  return prop && methods.includes(prop) ? ((node.arguments as AstNode[] | undefined) ?? []) : null;
}

function unwrapExpr(node: AstNode | null | undefined): AstNode | null {
  let cur = node ?? null;
  while (cur) {
    if (cur.type === 'ParenthesizedExpression' || cur.type === 'TSAsExpression' || cur.type === 'TSSatisfiesExpression' || cur.type === 'TSNonNullExpression' || cur.type === 'TSTypeAssertion') {
      cur = (cur.expression as AstNode | undefined) ?? null;
      continue;
    }
    const wrappedArgs = isObjectStaticCall(cur, ['freeze', 'seal']);
    if (wrappedArgs?.length) { cur = wrappedArgs[0] ?? null; continue; }
    break;
  }
  return cur;
}

function collectPatternNames(pattern: AstNode | null | undefined, out: string[]): void {
  if (!pattern) return;
  if (pattern.type === 'Identifier' && typeof pattern.name === 'string') out.push(pattern.name);
  else if (pattern.type === 'AssignmentPattern') collectPatternNames(pattern.left as AstNode | undefined, out);
  else if (pattern.type === 'RestElement') collectPatternNames(pattern.argument as AstNode | undefined, out);
  else if (pattern.type === 'ArrayPattern') {
    for (const el of (pattern.elements as Array<AstNode | null> | undefined) ?? []) collectPatternNames(el, out);
  } else if (pattern.type === 'ObjectPattern') {
    for (const prop of (pattern.properties as AstNode[] | undefined) ?? []) {
      collectPatternNames((prop.type === 'RestElement' ? prop.argument : prop.value) as AstNode | undefined, out);
    }
  }
}

function staticPropKey(node: AstNode | null | undefined, computed: boolean): string | null {
  if (!node) return null;
  if (!computed && node.type === 'Identifier' && typeof node.name === 'string') return node.name;
  if (node.type === 'StringLiteral' && typeof node.value === 'string') return node.value;
  if (node.type === 'NumericLiteral' && typeof node.value === 'number') return String(node.value);
  return null;
}

function normSlice(code: string, node: AstNode | null | undefined): string {
  if (!node || typeof node.start !== 'number' || typeof node.end !== 'number') return 'unknown';
  return code.slice(node.start, node.end).replace(/\s+/g, '');
}

function isModuleExportsNode(node: AstNode | null | undefined): boolean {
  const cur = unwrapExpr(node);
  if (!cur || cur.type !== 'MemberExpression') return false;
  const obj = unwrapExpr(cur.object as AstNode | undefined);
  return obj?.type === 'Identifier' && obj.name === 'module'
    && staticPropKey(cur.property as AstNode | undefined, Boolean(cur.computed)) === 'exports';
}

function isBareExportsIdentifier(node: AstNode | null | undefined): boolean {
  const cur = unwrapExpr(node);
  return Boolean(cur && cur.type === 'Identifier' && cur.name === 'exports');
}

function isExportsRootNode(node: AstNode | null | undefined): boolean {
  return isBareExportsIdentifier(node) || isModuleExportsNode(node);
}

interface LocalObjectBinding { props: Set<string>; resolved: boolean; }
type LocalObjectMap = Map<string, LocalObjectBinding>;
interface CjsState {
  topLevelCjs: Set<string>;
  nestedCjs: Set<string>;
  deferredCjs: Set<string>;
  topExportedBindings: Set<LocalObjectBinding>;
  nestedExportedBindings: Set<LocalObjectBinding>;
  liveExportsRef: { current: LocalObjectBinding };
  exportsDetached: boolean;
}
const DEFERRED_BODY_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'ObjectMethod', 'ClassMethod']);
const SCOPE_NODE_TYPES = new Set([
  'BlockStatement', 'SwitchCase', 'FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression',
  'CatchClause', 'ForStatement', 'ForInStatement', 'ForOfStatement',
]);

function snapshotLiveExports(state: CjsState, target?: ReadonlySet<string>, exportedBindings?: ReadonlySet<LocalObjectBinding>): Set<string> {
  const out = new Set<string>(state.liveExportsRef.current.props);
  for (const k of state.topLevelCjs) out.add(k);
  for (const b of state.topExportedBindings) for (const k of b.props) out.add(k);
  if (target) for (const k of target) out.add(k);
  if (exportedBindings) for (const b of exportedBindings) for (const k of b.props) out.add(k);
  return out;
}

function recordSpreadTarget(
  arg: AstNode | undefined, code: string, target: Set<string>, localObjects: LocalObjectMap, prevExports?: ReadonlySet<string>,
): void {
  const expr = unwrapExpr(arg);
  if (isExportsRootNode(expr)) {
    if (prevExports && prevExports.size > 0) {
      for (const k of prevExports) target.add(k);
      return;
    }
    target.add(`cjs:dyn:spread:${normSlice(code, arg)}`);
    return;
  }
  const binding = expr?.type === 'Identifier' && typeof expr.name === 'string' ? localObjects.get(expr.name) : undefined;
  if (binding) {
    for (const k of binding.props) target.add(k);
    if (binding.resolved) return;
  }
  target.add(`cjs:dyn:spread:${normSlice(code, arg)}`);
}

function collectObjectKeys(
  node: AstNode | null | undefined, code: string, target: Set<string>, localObjects: LocalObjectMap, prevExports?: ReadonlySet<string>,
): boolean {
  const cur = unwrapExpr(node);
  if (!cur) return false;
  if (isExportsRootNode(cur)) {
    if (prevExports && prevExports.size > 0) {
      for (const k of prevExports) target.add(k);
      return true;
    }
    return false;
  }
  if (cur.type === 'Identifier' && typeof cur.name === 'string') {
    const binding = localObjects.get(cur.name);
    if (!binding) return false;
    for (const k of binding.props) target.add(k);
    return binding.resolved;
  }
  const assignArgs = isObjectStaticCall(cur, ['assign']);
  if (assignArgs) {
    for (const arg of assignArgs) {
      if (arg.type === 'SpreadElement') recordSpreadTarget(arg.argument as AstNode | undefined, code, target, localObjects, prevExports);
      else if (!collectObjectKeys(arg, code, target, localObjects, prevExports)) target.add(`cjs:dyn:arg:${normSlice(code, arg)}`);
    }
    return true;
  }
  if (cur.type === 'ObjectExpression') {
    for (const prop of (cur.properties as AstNode[] | undefined) ?? []) {
      if (prop.type === 'SpreadElement') recordSpreadTarget(prop.argument as AstNode | undefined, code, target, localObjects, prevExports);
      else {
        const key = staticPropKey(prop.key as AstNode | undefined, Boolean(prop.computed));
        target.add(key !== null ? `cjs:${key}` : `cjs:dyn:key:${normSlice(code, prop.key as AstNode | undefined)}`);
      }
    }
    return true;
  }
  if (cur.type === 'ConditionalExpression') {
    const before = target.size;
    if (!collectObjectKeys(cur.consequent as AstNode | undefined, code, target, localObjects, prevExports)) {
      target.add(`cjs:dyn:arg:${normSlice(code, cur.consequent as AstNode | undefined)}`);
    }
    if (!collectObjectKeys(cur.alternate as AstNode | undefined, code, target, localObjects, prevExports)) {
      target.add(`cjs:dyn:arg:${normSlice(code, cur.alternate as AstNode | undefined)}`);
    }
    return target.size > before;
  }
  if (cur.type === 'LogicalExpression') {
    const before = target.size;
    if (!collectObjectKeys(cur.left as AstNode | undefined, code, target, localObjects, prevExports)) {
      target.add(`cjs:dyn:arg:${normSlice(code, cur.left as AstNode | undefined)}`);
    }
    if (!collectObjectKeys(cur.right as AstNode | undefined, code, target, localObjects, prevExports)) {
      target.add(`cjs:dyn:arg:${normSlice(code, cur.right as AstNode | undefined)}`);
    }
    return target.size > before;
  }
  if (cur.type === 'SequenceExpression') {
    const exprs = (cur.expressions as AstNode[] | undefined) ?? [];
    return exprs.length > 0 ? collectObjectKeys(exprs[exprs.length - 1], code, target, localObjects, prevExports) : false;
  }
  return false;
}

function extractCjsObjectProps(
  node: AstNode | null | undefined, code: string, target: Set<string>,
  allowDefaultFallback: boolean, localObjects: LocalObjectMap, exportedBindings: Set<LocalObjectBinding>,
  prevExports?: ReadonlySet<string>,
): void {
  let cur = unwrapExpr(node);
  while (cur?.type === 'AssignmentExpression' && cur.operator === '=' && isExportsRootNode(cur.left as AstNode | undefined)) {
    cur = unwrapExpr(cur.right as AstNode | undefined);
  }
  if (!cur) return;
  if (allowDefaultFallback && cur.type === 'Identifier' && typeof cur.name === 'string' && !isExportsRootNode(cur)) {
    let binding = localObjects.get(cur.name);
    if (!binding) {
      binding = { props: new Set(), resolved: false };
      localObjects.set(cur.name, binding);
    }
    exportedBindings.add(binding);
  }
  const beforeSize = target.size;
  if (collectObjectKeys(cur, code, target, localObjects, prevExports)) {
    if (allowDefaultFallback && target.size === beforeSize) target.add('cjs:default');
    return;
  }
  target.add(allowDefaultFallback ? 'cjs:default' : `cjs:dyn:arg:${normSlice(code, cur)}`);
}

function flattenTsName(node: AstNode | undefined): string[] {
  if (!node) return [];
  if (node.type === 'Identifier' && typeof node.name === 'string') return [node.name];
  if (node.type === 'StringLiteral' && typeof node.value === 'string') return [node.value];
  if (node.type === 'TSQualifiedName') {
    return [...flattenTsName(node.left as AstNode | undefined), ...flattenTsName(node.right as AstNode | undefined)];
  }
  return [];
}

function collectDeclarationExports(
  decl: AstNode, declKind: 'val' | 'type', exportsSet: Set<string>, nsPrefix: string, ambient: boolean,
): void {
  const qual = (kind: string, name: string) => exportsSet.add(`${kind}:${nsPrefix}${name}`);
  const id = decl.id as { name?: string; value?: string } | undefined;
  if (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration' || decl.type === 'TSDeclareFunction' || decl.type === 'TSEnumDeclaration' || decl.type === 'TSImportEqualsDeclaration') {
    if (id?.name) qual('val', id.name);
  } else if (decl.type === 'TSInterfaceDeclaration' || decl.type === 'TSTypeAliasDeclaration') {
    if (id?.name) qual('type', id.name);
  } else if (decl.type === 'TSModuleDeclaration') {
    const parts = flattenTsName(decl.id as AstNode | undefined);
    if (parts.length > 0) {
      let subPrefix = nsPrefix;
      for (const part of parts) {
        exportsSet.add(`${declKind}:${subPrefix}${part}`);
        subPrefix += `${part}.`;
      }
      let body = decl.body as AstNode | undefined;
      while (body?.type === 'TSModuleDeclaration') {
        const innerParts = flattenTsName(body.id as AstNode | undefined);
        if (innerParts.length === 0) break;
        for (const part of innerParts) {
          exportsSet.add(`${declKind}:${subPrefix}${part}`);
          subPrefix += `${part}.`;
        }
        body = body.body as AstNode | undefined;
      }
      if (body?.type === 'TSModuleBlock') {
        const nextAmbient = ambient || Boolean(decl.declare);
        for (const inner of (body.body as AstNode[] | undefined) ?? []) {
          collectEsmTopLevel(inner, exportsSet, subPrefix, nextAmbient);
        }
      }
    }
  } else if (decl.type === 'VariableDeclaration') {
    for (const d of (decl.declarations as AstNode[] | undefined) ?? []) {
      const names: string[] = [];
      collectPatternNames(d.id as AstNode | undefined, names);
      for (const n of names) qual(declKind, n);
    }
  }
}

function collectEsmTopLevel(stmt: AstNode, exportsSet: Set<string>, nsPrefix = '', ambient = false): void {
  const qual = (kind: string, name: string) => exportsSet.add(`${kind}:${nsPrefix}${name}`);
  if (!nsPrefix && stmt.type === 'ExportDefaultDeclaration') {
    exportsSet.add(`${stmt.exportKind === 'type' ? 'type' : 'val'}:default`);
    return;
  }
  if (!nsPrefix && stmt.type === 'ExportAllDeclaration') {
    exportsSet.add(`${stmt.exportKind === 'type' ? 'type' : 'val'}:*:${(stmt.source as { value?: string } | undefined)?.value ?? ''}`);
    return;
  }
  if (!nsPrefix && stmt.type === 'TSExportAssignment') { exportsSet.add('cjs:export='); return; }
  if (stmt.type === 'TSImportEqualsDeclaration' && (stmt.isExport || ambient)) {
    const id = stmt.id as { name?: string } | undefined;
    if (id?.name) qual('val', id.name);
    return;
  }
  if (stmt.type === 'TSModuleDeclaration' && (stmt.declare || ambient)) {
    collectDeclarationExports(stmt, 'val', exportsSet, nsPrefix, true);
    return;
  }
  if (stmt.type !== 'ExportNamedDeclaration') {
    if (ambient) collectDeclarationExports(stmt, 'val', exportsSet, nsPrefix, true);
    return;
  }
  const declKind = stmt.exportKind === 'type' ? 'type' : 'val';
  const decl = stmt.declaration as AstNode | undefined;
  if (decl) collectDeclarationExports(decl, declKind, exportsSet, nsPrefix, ambient);
  for (const spec of (stmt.specifiers as AstNode[] | undefined) ?? []) {
    if (spec.type === 'ExportNamespaceSpecifier') {
      const exp = spec.exported as { name?: string; value?: string } | undefined;
      const name = exp?.name ?? exp?.value;
      if (name) qual(declKind, `*as:${name}`);
    } else if (spec.type === 'ExportDefaultSpecifier') {
      qual('val', 'default');
    } else if (spec.type === 'ExportSpecifier') {
      const kind = (declKind === 'type' || spec.exportKind === 'type') ? 'type' : 'val';
      const exp = spec.exported as { name?: string; value?: string } | undefined;
      const name = exp?.name ?? exp?.value;
      if (name) qual(kind, name);
    }
  }
}

function collectObjectMutationArgs(
  method: string | undefined, objArgs: readonly AstNode[], code: string,
  target: Set<string>, localObjects: LocalObjectMap, exportedBindings: Set<LocalObjectBinding>,
  strictFallback: boolean, prevExports?: ReadonlySet<string>,
): void {
  if (method === 'assign') {
    for (let i = 1; i < objArgs.length; i++) {
      const arg = objArgs[i]!;
      if (arg.type === 'SpreadElement') recordSpreadTarget(arg.argument as AstNode | undefined, code, target, localObjects, prevExports);
      else if (strictFallback) extractCjsObjectProps(arg, code, target, false, localObjects, exportedBindings, prevExports);
      else collectObjectKeys(arg, code, target, localObjects, prevExports);
    }
  } else if (method === 'defineProperty') {
    const key = staticPropKey(objArgs[1], true);
    target.add(key !== null ? `cjs:${key}` : `cjs:dyn:key:${normSlice(code, objArgs[1])}`);
  } else if (method === 'defineProperties') {
    if (strictFallback) extractCjsObjectProps(objArgs[1], code, target, false, localObjects, exportedBindings, prevExports);
    else collectObjectKeys(objArgs[1], code, target, localObjects, prevExports);
  }
}

function isModuleExportsReplacement(expr: AstNode | undefined): { replaces: boolean; rebindsExports: boolean; rhs?: AstNode } {
  if (!expr || expr.type !== 'AssignmentExpression' || expr.operator !== '=') return { replaces: false, rebindsExports: false };
  const left = expr.left as AstNode | undefined;
  const right = unwrapExpr(expr.right as AstNode | undefined);
  if (isModuleExportsNode(left)) {
    const rebinds = Boolean(right?.type === 'AssignmentExpression' && right.operator === '=' && isBareExportsIdentifier(right.left as AstNode | undefined));
    return { replaces: true, rebindsExports: rebinds, rhs: rebinds ? (right!.right as AstNode | undefined) : (expr.right as AstNode | undefined) };
  }
  if (isBareExportsIdentifier(left) && right?.type === 'AssignmentExpression' && right.operator === '=' && isModuleExportsNode(right.left as AstNode | undefined)) {
    return { replaces: true, rebindsExports: true, rhs: right.right as AstNode | undefined };
  }
  return { replaces: false, rebindsExports: false };
}

function recordLocalObjectUpdate(
  node: AstNode, code: string, localObjects: LocalObjectMap, exportedBindings: Set<LocalObjectBinding>,
  state: CjsState,
): void {
  const prevExports = snapshotLiveExports(state, undefined, exportedBindings);
  const bind = (name: string, expr: AstNode | undefined) => {
    const unwrapped = unwrapExpr(expr);
    if (isExportsRootNode(unwrapped)) {
      if (state.exportsDetached && isBareExportsIdentifier(unwrapped)) {
        localObjects.set(name, { props: new Set(), resolved: false });
        return;
      }
      localObjects.set(name, state.liveExportsRef.current);
      exportedBindings.add(state.liveExportsRef.current);
      return;
    }
    if (unwrapped?.type === 'AssignmentExpression' && unwrapped.operator === '=' && isExportsRootNode(unwrapped.left as AstNode | undefined)) {
      const props = new Set<string>();
      const resolved = collectObjectKeys(unwrapped.right as AstNode | undefined, code, props, localObjects, prevExports);
      const b: LocalObjectBinding = { props, resolved };
      localObjects.set(name, b);
      if (!(state.exportsDetached && isBareExportsIdentifier(unwrapped.left as AstNode | undefined))) exportedBindings.add(b);
      return;
    }
    if (unwrapped?.type === 'Identifier' && typeof unwrapped.name === 'string' && localObjects.has(unwrapped.name)) {
      localObjects.set(name, localObjects.get(unwrapped.name)!);
      return;
    }
    const props = new Set<string>();
    const resolved = collectObjectKeys(expr, code, props, localObjects, prevExports);
    localObjects.set(name, { props, resolved });
  };
  if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') {
    const id = node.id as AstNode | undefined;
    if (id?.type === 'Identifier' && typeof id.name === 'string' && !localObjects.has(id.name)) {
      localObjects.set(id.name, { props: new Set(), resolved: false });
    }
    return;
  }
  if (node.type === 'ImportDeclaration') {
    for (const spec of (node.specifiers as AstNode[] | undefined) ?? []) {
      const local = spec.local as AstNode | undefined;
      if (local?.type === 'Identifier' && typeof local.name === 'string') {
        localObjects.set(local.name, { props: new Set(), resolved: false });
      }
    }
    return;
  }
  if (node.type === 'VariableDeclaration') {
    for (const d of (node.declarations as AstNode[] | undefined) ?? []) {
      const id = d.id as AstNode | undefined;
      if (id?.type === 'Identifier' && typeof id.name === 'string') bind(id.name, d.init as AstNode | undefined);
    }
    return;
  }
  if (node.type === 'AssignmentExpression' && node.operator === '=') {
    const left = node.left as AstNode | undefined;
    if (left?.type === 'Identifier' && typeof left.name === 'string' && left.name !== 'exports') {
      bind(left.name, node.right as AstNode | undefined);
      return;
    }
    if (left?.type === 'MemberExpression' && (left.object as AstNode | undefined)?.type === 'Identifier') {
      const binding = localObjects.get((left.object as { name?: string }).name ?? '');
      if (binding) {
        const key = staticPropKey(left.property as AstNode | undefined, Boolean(left.computed));
        binding.props.add(key !== null ? `cjs:${key}` : `cjs:dyn:key:${normSlice(code, left.property as AstNode | undefined)}`);
      }
    }
    return;
  }
  const objArgs = isObjectStaticCall(node, ['assign', 'defineProperty', 'defineProperties']);
  if (objArgs && objArgs.length >= 2 && objArgs[0]?.type === 'Identifier') {
    const binding = localObjects.get((objArgs[0] as { name?: string }).name ?? '');
    if (!binding) return;
    collectObjectMutationArgs(((node.callee as AstNode).property as { name?: string }).name, objArgs, code, binding.props, localObjects, exportedBindings, false, prevExports);
  }
}

function recordCjsNode(
  node: AstNode, code: string, target: Set<string>, isDirectTopLevelStmt: boolean,
  localObjects: LocalObjectMap, exportedBindings: Set<LocalObjectBinding>, state: CjsState,
): void {
  if (node.type === 'AssignmentExpression' && node.operator === '=') {
    const repl = isModuleExportsReplacement(node);
    if (repl.replaces) {
      const prevExports = snapshotLiveExports(state, target, exportedBindings);
      if (isDirectTopLevelStmt) {
        state.topLevelCjs.clear();
        state.nestedCjs.clear();
        state.topExportedBindings.clear();
        state.nestedExportedBindings.clear();
        state.liveExportsRef.current = { props: new Set(), resolved: false };
        state.exportsDetached = !repl.rebindsExports;
      }
      const added = new Set<string>();
      extractCjsObjectProps(repl.rhs, code, added, true, localObjects, exportedBindings, prevExports);
      for (const k of added) { target.add(k); state.liveExportsRef.current.props.add(k); }
      return;
    }
    const left = unwrapExpr(node.left as AstNode | undefined);
    if (left?.type === 'MemberExpression' && isExportsRootNode(left.object as AstNode | undefined)) {
      if (state.exportsDetached && isBareExportsIdentifier(left.object as AstNode | undefined)) return;
      const key = staticPropKey(left.property as AstNode | undefined, Boolean(left.computed));
      const entry = key !== null ? `cjs:${key}` : `cjs:dyn:key:${normSlice(code, left.property as AstNode | undefined)}`;
      target.add(entry);
      state.liveExportsRef.current.props.add(entry);
      return;
    }
  }
  const objArgs = isObjectStaticCall(node, ['assign', 'defineProperty', 'defineProperties']);
  if (objArgs && objArgs.length >= 2 && isExportsRootNode(objArgs[0])) {
    if (state.exportsDetached && isBareExportsIdentifier(objArgs[0])) return;
    const prevExports = snapshotLiveExports(state, target, exportedBindings);
    const added = new Set<string>();
    collectObjectMutationArgs(((node.callee as AstNode).property as { name?: string }).name, objArgs, code, added, localObjects, exportedBindings, true, prevExports);
    for (const k of added) { target.add(k); state.liveExportsRef.current.props.add(k); }
  }
}

function walkCjsSubtree(
  node: unknown, code: string, target: Set<string>, localObjects: LocalObjectMap,
  exportedBindings: Set<LocalObjectBinding>, state: CjsState, depth = 0, inDeferred = false,
): void {
  if (!node || typeof node !== 'object' || depth > 256) return;
  if (Array.isArray(node)) { for (const item of node) walkCjsSubtree(item, code, target, localObjects, exportedBindings, state, depth + 1, inDeferred); return; }
  const ast = node as AstNode;
  if (typeof ast.type !== 'string') return;
  const nextDeferred = inDeferred || DEFERRED_BODY_TYPES.has(ast.type);
  const scopeObjs = SCOPE_NODE_TYPES.has(ast.type) ? new Map(localObjects) : localObjects;
  if (ast.type === 'FunctionDeclaration' || ast.type === 'FunctionExpression' || ast.type === 'ArrowFunctionExpression') {
    if (ast.type === 'FunctionDeclaration') {
      const id = ast.id as AstNode | undefined;
      if (id?.type === 'Identifier' && typeof id.name === 'string' && !localObjects.has(id.name)) {
        const b: LocalObjectBinding = { props: new Set(), resolved: false };
        localObjects.set(id.name, b);
        scopeObjs.set(id.name, b);
      }
    }
    const paramNames: string[] = [];
    for (const p of (ast.params as AstNode[] | undefined) ?? []) collectPatternNames(p, paramNames);
    for (const pn of paramNames) scopeObjs.set(pn, { props: new Set(), resolved: false });
  } else {
    recordLocalObjectUpdate(ast, code, scopeObjs, exportedBindings, state);
  }
  recordCjsNode(ast, code, nextDeferred ? state.deferredCjs : target, false, scopeObjs, exportedBindings, state);
  for (const [k, v] of Object.entries(ast)) {
    if (k === 'loc' || k === 'start' || k === 'end' || k === 'leadingComments' || k === 'trailingComments' || k === 'innerComments') continue;
    if (v && typeof v === 'object') walkCjsSubtree(v, code, target, scopeObjs, exportedBindings, state, depth + 1, nextDeferred);
  }
}

export function extractJsTsExports(filePath: string, code: string): { ok: true; exports: Set<string> } | { ok: false; reason: string } {
  const parsed = parseJsTsAst(filePath, code);
  if (!parsed.ok) return parsed;
  const exportsSet = new Set<string>();
  const state: CjsState = {
    topLevelCjs: new Set(),
    nestedCjs: new Set(),
    deferredCjs: new Set(),
    topExportedBindings: new Set(),
    nestedExportedBindings: new Set(),
    liveExportsRef: { current: { props: new Set<string>(), resolved: false } },
    exportsDetached: false,
  };
  const localObjects: LocalObjectMap = new Map();
  const body = (parsed.program.body as AstNode[] | undefined) ?? [];
  for (const stmt of body) {
    if (stmt.type === 'FunctionDeclaration') {
      const id = stmt.id as AstNode | undefined;
      if (id?.type === 'Identifier' && typeof id.name === 'string' && !localObjects.has(id.name)) {
        localObjects.set(id.name, { props: new Set(), resolved: false });
      }
    }
  }
  for (const stmt of body) {
    recordLocalObjectUpdate(stmt, code, localObjects, state.topExportedBindings, state);
    collectEsmTopLevel(stmt, exportsSet);
    if (stmt.type === 'TSExportAssignment') {
      extractCjsObjectProps(stmt.expression as AstNode | undefined, code, state.topLevelCjs, true, localObjects, state.topExportedBindings);
      continue;
    }
    if (stmt.type === 'VariableDeclaration') {
      for (const d of (stmt.declarations as AstNode[] | undefined) ?? []) {
        const init = d.init as AstNode | undefined;
        if (init && !isExportsRootNode(init)) walkCjsSubtree(init, code, state.nestedCjs, localObjects, state.nestedExportedBindings, state, 1);
      }
      continue;
    }
    if (stmt.type === 'ExpressionStatement') {
      const expr = stmt.expression as AstNode | undefined;
      if (expr && (expr.type === 'AssignmentExpression' || expr.type === 'CallExpression')) {
        recordLocalObjectUpdate(expr, code, localObjects, state.topExportedBindings, state);
        recordCjsNode(expr, code, state.topLevelCjs, true, localObjects, state.topExportedBindings, state);
        if (expr.type === 'AssignmentExpression') {
          const repl = isModuleExportsReplacement(expr);
          const rhs = repl.replaces ? repl.rhs : (expr.right as AstNode | undefined);
          if (rhs) walkCjsSubtree(rhs, code, state.nestedCjs, localObjects, state.nestedExportedBindings, state, 1);
        } else if (expr.type === 'CallExpression') {
          walkCjsSubtree(expr.callee, code, state.nestedCjs, localObjects, state.nestedExportedBindings, state, 1);
          for (const a of (expr.arguments as AstNode[] | undefined) ?? []) walkCjsSubtree(a, code, state.nestedCjs, localObjects, state.nestedExportedBindings, state, 1);
        }
        continue;
      }
    }
    walkCjsSubtree(stmt, code, state.nestedCjs, localObjects, state.nestedExportedBindings, state, 1);
  }
  for (const k of state.topLevelCjs) exportsSet.add(k);
  for (const k of state.nestedCjs) exportsSet.add(k);
  for (const k of state.deferredCjs) exportsSet.add(k);
  for (const b of state.topExportedBindings) for (const k of b.props) exportsSet.add(k);
  for (const b of state.nestedExportedBindings) for (const k of b.props) exportsSet.add(k);
  return { ok: true, exports: exportsSet };
}

export function isSensitiveDeletionPath(filePath: string, changedLines: readonly string[], riskPaths?: readonly string[]): boolean {
  if (isGatePath(filePath)) return true;
  if (riskPaths?.length && matchesAny(riskPaths, filePath)) return true;
  if (pathTokens(filePath).some(t => SENSITIVE_PATH_TOKEN_SET.has(t))) return true;
  return changedLines.length > 0 && matchRisk({ codePaths: [filePath], added: { [filePath]: [...changedLines] }, removed: {}, scopeAuth: false }).size > 0;
}

function hasPureDeletionHunk(
  filePath: string,
  blocks?: Readonly<Record<string, ReadonlyArray<{ removed: readonly string[]; added: readonly string[] }>>>,
  removed?: Readonly<Record<string, readonly string[]>>,
): boolean {
  const fileBlocks = blocks?.[filePath];
  if (fileBlocks && fileBlocks.length > 0) return fileBlocks.some(b => b.removed.some(l => l.trim().length > 0) && !b.added.some(l => l.trim().length > 0));
  return (removed?.[filePath] ?? []).some(l => l.trim().length > 0);
}

/** Fail-closed guard for whole-file deletes, removed exports, sensitive deletions, and non-JS/TS pure deletes. */
export function evaluateScopedDeletionGuard(input: ScopedDeletionGuardInput): ScopedDeletionGuardResult {
  const reasons: string[] = [];
  if (input.deleted?.length) reasons.push(`whole_file_delete: ${input.deleted.slice(0, 3).join(', ')}`);
  const deletedSet = new Set(input.deleted ?? []);
  for (const p of input.paths) {
    if (deletedSet.has(p) || input.excluded?.has(p)) continue;
    if (classifyPath(p, input.root) === 'docs') continue;
    const rem = input.removed?.[p] ?? [];
    const add = input.added?.[p] ?? [];
    const isJsTs = JS_TS_PATH_RE.test(p);

    if (isJsTs) {
      const before = input.beforeText?.[p];
      const after = input.afterText?.[p];
      if (before !== undefined && after !== undefined) {
        const beforeRes = extractJsTsExports(p, before);
        const afterRes = extractJsTsExports(p, after);
        if (!beforeRes.ok) reasons.push(`export_parse_failed: ${p} (${beforeRes.reason})`);
        else if (!afterRes.ok) reasons.push(`export_parse_failed: ${p} (${afterRes.reason})`);
        else {
          const missing = [...beforeRes.exports].filter(tok => !afterRes.exports.has(tok));
          if (missing.length > 0) reasons.push(`removed_export: ${p} (${missing[0]})`);
        }
      } else if (rem.some(l => FALLBACK_EXPORT_LINE_RE.test(l))) {
        reasons.push(`removed_export: ${p} (missing_full_text)`);
      }
    }

    const hasNonEmptyRemoved = rem.some(l => l.trim().length > 0);
    if (hasNonEmptyRemoved && isSensitiveDeletionPath(p, [...add, ...rem], input.riskPaths)) {
      reasons.push(`sensitive_delete: ${p}`);
    } else if (!isJsTs && hasNonEmptyRemoved && hasPureDeletionHunk(p, input.blocks, input.removed)) {
      reasons.push(`non_js_ts_pure_delete: ${p}`);
    }
  }
  return { allowScoped: reasons.length === 0, reasons };
}

/** Batch-load before/after blobs for all modified non-deleted JS/TS files via one git cat-file --batch --buffer call. */
export function loadJsTsTexts(
  root: string, rangeBase: string, rangeHead: string, commit: Collected, excluded: ReadonlySet<string>,
): { ok: true; beforeText: Record<string, string>; afterText: Record<string, string> } | { ok: false; failedPath: string } {
  const beforeText: Record<string, string> = {};
  const afterText: Record<string, string> = {};
  const deletedSet = new Set(commit.deleted);
  const createdSet = new Set(commit.created);
  const targets: string[] = [];
  for (const p of commit.paths) {
    if (deletedSet.has(p) || excluded.has(p)) continue;
    if (classifyPath(p, commit.root) === 'docs' || !JS_TS_PATH_RE.test(p)) continue;
    if (p.includes('\n') || p.includes('\r')) return { ok: false, failedPath: p };
    targets.push(p);
  }
  if (targets.length === 0) return { ok: true, beforeText, afterText };

  const specs = targets.flatMap(p => [
    { path: p, side: 'before' as const, spec: `${rangeBase}:${p}` },
    { path: p, side: 'after' as const, spec: `${rangeHead}:${p}` },
  ]);
  const res = spawnSync('git', ['-c', 'core.quotePath=false', 'cat-file', '--batch', '--buffer'], {
    cwd: root, input: specs.map(s => s.spec).join('\n') + '\n', timeout: 30_000, maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0 || !Buffer.isBuffer(res.stdout)) return { ok: false, failedPath: targets[0]! };
  const buf = res.stdout;
  let offset = 0;
  for (const entry of specs) {
    const nl = buf.indexOf(0x0a, offset);
    if (nl < 0) return { ok: false, failedPath: entry.path };
    const header = buf.subarray(offset, nl).toString('utf8');
    offset = nl + 1;
    if (header.endsWith(' missing')) {
      if (entry.side === 'before' && createdSet.has(entry.path)) { beforeText[entry.path] = ''; continue; }
      return { ok: false, failedPath: entry.path };
    }
    const parts = header.split(' ');
    const byteLen = Number(parts[2]);
    if (parts[1] !== 'blob' || !Number.isInteger(byteLen) || byteLen < 0 || offset + byteLen > buf.length) {
      return { ok: false, failedPath: entry.path };
    }
    const text = buf.subarray(offset, offset + byteLen).toString('utf8');
    offset += byteLen;
    if (offset < buf.length && buf[offset] === 0x0a) offset += 1;
    if (entry.side === 'before') beforeText[entry.path] = text;
    else afterText[entry.path] = text;
  }
  return { ok: true, beforeText, afterText };
}

/** Derive review.risk_paths and active excluded paths identically from the anchor-head base policy. */
export function loadAnchorRangePolicy(input: AnchorRangePolicyInput): AnchorRangePolicy {
  if (!input.policyRef || !SHA40_RE.test(input.policyRef)) {
    return { ok: false, riskPaths: [], excluded: new Set(), exclusion: { state: 'none' }, declaresExclude: false, reason: 'invalid_policy_ref' };
  }
  const policy = loadPolicyAt(input.root, input.policyRef, input.ref);
  if (!policy || isUnavailable(policy) || policy.errors.length > 0) {
    return { ok: false, riskPaths: [], excluded: new Set(), exclusion: { state: 'none' }, declaresExclude: false, reason: 'policy_unavailable' };
  }
  const riskPaths = reviewPolicy(policy.policy).risk_paths;
  const declaresExclude = policy.policy.review_exclude_paths.length > 0;
  const exclusion = reviewExclude({
    root: input.root, baseSha: input.policyRef, ref: input.ref, mergeBase: input.rangeBase, head: input.rangeHead,
    perPath: input.commit.perPath, added: input.commit.added, removed: input.commit.removed,
    executables: input.commit.executables, classRoot: input.commit.root ?? [], gateTagged: input.gateTaggedPaths,
    context: input.context, vendoredFetch: input.vendoredFetch ?? true, builtExec: input.builtExec ?? false,
  });
  if (exclusion.state === 'refused') {
    return { ok: false, riskPaths, excluded: new Set(), exclusion, declaresExclude, reason: 'review_exclude_refused' };
  }
  return { ok: true, riskPaths, excluded: exclusion.state === 'active' ? exclusion.excluded : new Set(), exclusion, declaresExclude };
}

/** Shared planner/verifier narrow-recheck eligibility check using the anchor-head base policy and deletion guard. */
export function verifyNarrowRecheckRange(input: NarrowRecheckRangeInput): NarrowRecheckRangeResult {
  const fail = (reasons: string[], riskPaths: string[] = [], excluded: ReadonlySet<string> = new Set(), runtimeLines: number | null = null): NarrowRecheckRangeResult => ({
    ok: false, reasons, runtimeLines, riskPaths, excluded, deletionGuard: { allowScoped: false, reasons },
  });
  const commit = input.commit ?? collectCommit(input.root, input.rangeBase, input.rangeHead);
  if (commit.errors.length > 0) return fail(['range_collect_failed']);
  const anchorPolicy = loadAnchorRangePolicy({
    root: input.root, policyRef: input.policyRef, ref: input.ref, rangeBase: input.rangeBase, rangeHead: input.rangeHead,
    commit, gateTaggedPaths: input.gateTaggedPaths, context: input.context, builtExec: input.builtExec, vendoredFetch: input.vendoredFetch,
  });
  if (!anchorPolicy.ok) return fail([anchorPolicy.reason ?? 'anchor_policy_unavailable'], anchorPolicy.riskPaths, anchorPolicy.excluded);
  if (commit.deferredRemoved?.length) {
    const keepRemoved = commit.deferredRemoved.filter(p => !anchorPolicy.excluded.has(p));
    if (keepRemoved.length > 0 && !hydrateRemoved(input.root, [input.rangeBase, input.rangeHead], commit, anchorPolicy.excluded)) {
      return fail(['range_hydrate_removed_failed'], anchorPolicy.riskPaths, anchorPolicy.excluded);
    }
  }
  const rangeClassInput: ClassInput = {
    ...commit, scope: input.scope, gateTagged: input.gateTagged,
    ...(input.wholeClassInput.registry ? { registry: input.wholeClassInput.registry } : {}),
    ...(anchorPolicy.riskPaths.length ? { riskPaths: anchorPolicy.riskPaths } : {}),
    ...(anchorPolicy.excluded.size ? { excluded: anchorPolicy.excluded } : {}),
  };
  const range = depthOfCommitInput(rangeClassInput);
  const reasons: string[] = [];
  if (input.gateTagged === null) reasons.push('range_gate_scan_unavailable');
  if (range.errors.length > 0) reasons.push('range_depth_error');
  if (range.class === 'gate') reasons.push('range_gate_class');
  if (range.risk.length > 0) reasons.push(`range_risk:${range.risk.join(',')}`);
  if (range.depth === 'full') reasons.push('range_full_depth');
  if (commit.executables.length > 0) reasons.push('range_executables');
  if (typeof range.runtimeLines !== 'number' || !Number.isFinite(range.runtimeLines) || range.runtimeLines < 0 || range.runtimeLines > SCOPED_RANGE_LINES) {
    reasons.push('runtime_lines_over_limit');
  }
  const hasNewCodePath = !input.priorPaths || commit.paths.some(
    p => !input.stamps.has(p) && !anchorPolicy.excluded.has(p) && classifyPath(p, commit.root ?? input.root) === 'code' && !input.priorPaths!.has(p),
  );
  if (hasNewCodePath) reasons.push('new_code_path');
  const hasNarrowExcluded = commit.paths.some(
    p => !input.stamps.has(p) && (
      anchorPolicy.excluded.has(p)
      || Boolean(input.wholeClassInput.excluded?.has(p))
      || isNarrowExcludedPath(rangeClassInput, p)
      || isNarrowExcludedPath(input.wholeClassInput, p)
    ),
  );
  if (hasNarrowExcluded) reasons.push('narrow_excluded_path');
  if (reasons.length > 0) return fail(reasons, anchorPolicy.riskPaths, anchorPolicy.excluded, range.runtimeLines);

  const loadedTexts = loadJsTsTexts(input.root, input.rangeBase, input.rangeHead, commit, anchorPolicy.excluded);
  if (!loadedTexts.ok) return fail([`unreadable_js_ts_text: ${loadedTexts.failedPath}`], anchorPolicy.riskPaths, anchorPolicy.excluded, range.runtimeLines);
  const deletionGuard = evaluateScopedDeletionGuard({
    paths: commit.paths, deleted: commit.deleted, added: commit.added, removed: commit.removed, blocks: commit.blocks,
    beforeText: loadedTexts.beforeText, afterText: loadedTexts.afterText,
    excluded: anchorPolicy.excluded, riskPaths: anchorPolicy.riskPaths, root: commit.root,
  });
  if (!deletionGuard.allowScoped) reasons.push(...deletionGuard.reasons);
  return { ok: reasons.length === 0, reasons, runtimeLines: range.runtimeLines, riskPaths: anchorPolicy.riskPaths, excluded: anchorPolicy.excluded, deletionGuard };
}

function isMergeBaseReader(r: NarrowRecheckManifestReader): boolean {
  const role = r.role ?? '';
  const readerBase = (r.reader ?? '').replace(/#\d+\/\d+$/, '');
  return role === 'outside-voice' || role === 'adversarial-native' || role === 'targeted' || r.stage === 'voices'
    || readerBase === 'outside-voice' || readerBase === 'adversarial-native' || readerBase === 'adversarial' || readerBase === 'targeted';
}

function validateManifestReaders(
  readers: unknown,
  rangeBase: string,
  manifestMb: string | null,
  manifestDiffBase: string | undefined,
): boolean {
  if (!Array.isArray(readers) || readers.length === 0) return false;
  let hasNonAudit = false;
  for (const entry of readers) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const r = entry as NarrowRecheckManifestReader;
    if (typeof r.reader !== 'string' || !r.reader.trim()) return false;
    if (r.diff_base !== undefined && typeof r.diff_base !== 'string') return false;
    const eff = r.diff_base !== undefined ? r.diff_base : manifestDiffBase;
    const expected = isMergeBaseReader(r) ? manifestMb : rangeBase;
    if (!expected || typeof eff !== 'string' || !SHA40_RE.test(eff) || eff.toLowerCase() !== expected) return false;
    if (r.stage !== 'first' && r.stage !== 'audit' && r.role !== 'audit') hasNonAudit = true;
  }
  return hasNonAudit;
}

/** Verify that a dispatched scoped round's pass-manifest.json binds to the expected anchor, head, tree, base, merge_base, and reader diff_bases. */
export function readVerifiedScopedReuseManifest(
  rec: ScopedReuseRecordLike,
  expectedRangeBase: string,
  expectedHead: string,
  expectedTree: string,
  expectedBaseName?: string,
  expectedMergeBase?: string,
): VerifiedScopedReuseManifestResult {
  const manifestPath = rec.out
    ? path.join(rec.out, 'pass-manifest.json')
    : rec.evidence_paths?.find(p => path.basename(p) === 'pass-manifest.json');
  if (!manifestPath) return { ok: false, reason: 'missing_scoped_manifest' };
  try {
    if (rec.out) {
      const outSt = fs.lstatSync(rec.out);
      if (outSt.isSymbolicLink()) return { ok: false, reason: 'symlinked_scoped_manifest' };
      if (!outSt.isDirectory()) return { ok: false, reason: 'invalid_scoped_manifest' };
    }
    const dirSt = fs.lstatSync(path.dirname(manifestPath));
    if (dirSt.isSymbolicLink()) return { ok: false, reason: 'symlinked_scoped_manifest' };
    if (!dirSt.isDirectory()) return { ok: false, reason: 'invalid_scoped_manifest' };
    const fileSt = fs.lstatSync(manifestPath);
    if (fileSt.isSymbolicLink()) return { ok: false, reason: 'symlinked_scoped_manifest' };
    if (!fileSt.isFile()) return { ok: false, reason: 'invalid_scoped_manifest' };
  } catch {
    return { ok: false, reason: 'unreadable_scoped_manifest' };
  }
  let parsed: unknown;
  try { parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { return { ok: false, reason: 'unreadable_scoped_manifest' }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, reason: 'invalid_scoped_manifest' };
  const mf = parsed as NarrowRecheckManifestShape;
  if (mf.version !== 1) return { ok: false, reason: 'invalid_scoped_manifest' };
  if (mf.retired_zero_readers === true) return { ok: false, reason: 'retired_zero_readers' };
  if (mf.next !== 'scoped' || mf.narrow_recheck !== true) return { ok: false, reason: 'not_scoped_manifest' };
  if (mf.voices_only || mf.citation || mf.read_only) return { ok: false, reason: 'disallowed_manifest_mode' };
  if (expectedBaseName !== undefined) {
    if (typeof mf.base !== 'string' || !mf.base.trim() || mf.base.trim().replace(/^origin\//, '') !== expectedBaseName) {
      return { ok: false, reason: 'base_mismatch' };
    }
  }
  const mfMb = typeof mf.merge_base === 'string' && SHA40_RE.test(mf.merge_base) ? mf.merge_base.toLowerCase() : null;
  if (expectedMergeBase !== undefined) {
    if (!mfMb || mfMb !== expectedMergeBase.toLowerCase()) return { ok: false, reason: 'merge_base_mismatch' };
  }
  const expRb = expectedRangeBase.toLowerCase();
  if (typeof mf.range_base !== 'string' || mf.range_base.toLowerCase() !== expRb) return { ok: false, reason: 'range_base_mismatch' };
  if (typeof mf.diff_base !== 'string' || mf.diff_base.toLowerCase() !== expRb) return { ok: false, reason: 'diff_base_mismatch' };
  if (typeof mf.bound_head !== 'string' || mf.bound_head.toLowerCase() !== expectedHead.toLowerCase()) return { ok: false, reason: 'bound_head_mismatch' };
  if (typeof mf.bound_tree !== 'string' || mf.bound_tree.toLowerCase() !== expectedTree.toLowerCase()) return { ok: false, reason: 'bound_tree_mismatch' };
  if (!validateManifestReaders(mf.readers, expRb, mfMb, mf.diff_base)) return { ok: false, reason: 'reader_diff_base_mismatch' };
  return { ok: true, manifest: mf };
}

function runGateSummary(workdir: string, env: NodeJS.ProcessEnv, args: string[]): { count: number | null; paths: Set<string> | null } {
  const g = runScriptSync(path.join(BIN_DIR, 'gstack-gate-diff'), [...args, '--format', 'summary'], {
    cwd: workdir, env, encoding: 'utf8', timeout: 60_000, maxBuffer: 32 * 1024 * 1024,
  });
  if (g.status !== 0 || !g.stdout) return { count: null, paths: null };
  const lines = g.stdout.split('\n');
  const m = /tagged=\{([^}]*)\}/.exec(lines[0] ?? '');
  const count = m ? m[1]!.split(',').reduce((n, p) => n + (Number(p.split(':')[1]) || 0), 0) : null;
  if (count === null) return { count: null, paths: null };
  const paths = new Set<string>();
  for (const line of lines.slice(1)) {
    try { const row = JSON.parse(line) as { path?: string; tags?: unknown[] }; if (row.path && row.tags?.length) paths.add(row.path); } catch {}
  }
  return { count, paths };
}

function scopeMap(workdir: string, env: NodeJS.ProcessEnv, args: string[]): Record<string, string> {
  const r = runDiffScope(args, { cwd: workdir, env });
  const s: Record<string, string> = {};
  for (const l of r.stdout.split('\n')) { const m = /^(SCOPE_[A-Z_]+)=(.*)$/.exec(l); if (m) s[m[1]!] = m[2]!; }
  if (r.exitCode !== 0 && !s.SCOPE_ERROR) s.SCOPE_ERROR = `exit ${r.exitCode}`;
  return s;
}

function validateManifestBindings(
  workdir: string, head: string, baseName: string, manifest: NarrowRecheckManifestShape,
): { ok: true; rangeBase: string; manifestMb: string } | { ok: false; reason: string } {
  if (manifest.version !== 1) return { ok: false, reason: 'invalid_scoped_manifest' };
  if (manifest.retired_zero_readers === true) return { ok: false, reason: 'retired_zero_readers' };
  if (manifest.next !== 'scoped' || manifest.narrow_recheck !== true) return { ok: false, reason: 'not_narrow_recheck_manifest' };
  if (manifest.voices_only || manifest.citation || manifest.read_only) return { ok: false, reason: 'disallowed_manifest_mode' };
  if (!SHA40_RE.test(head)) return { ok: false, reason: 'invalid_head' };
  if (typeof manifest.bound_head !== 'string' || !SHA40_RE.test(manifest.bound_head) || manifest.bound_head.toLowerCase() !== head.toLowerCase()) {
    return { ok: false, reason: 'bound_head_mismatch' };
  }
  const headTree = gitOut(workdir, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${head}^{tree}`])?.trim().toLowerCase() ?? '';
  if (!SHA40_RE.test(headTree) || typeof manifest.bound_tree !== 'string' || !SHA40_RE.test(manifest.bound_tree) || manifest.bound_tree.toLowerCase() !== headTree) {
    return { ok: false, reason: 'bound_tree_mismatch' };
  }
  if (typeof manifest.base !== 'string' || !manifest.base.trim() || manifest.base.trim().replace(/^origin\//, '') !== baseName) {
    return { ok: false, reason: 'base_mismatch' };
  }
  const rangeBase = typeof manifest.range_base === 'string' && SHA40_RE.test(manifest.range_base) ? manifest.range_base.toLowerCase() : null;
  const manifestMb = typeof manifest.merge_base === 'string' && SHA40_RE.test(manifest.merge_base) ? manifest.merge_base.toLowerCase() : null;
  if (!rangeBase || !manifestMb) return { ok: false, reason: 'missing_manifest_anchors' };
  if (typeof manifest.diff_base !== 'string' || !SHA40_RE.test(manifest.diff_base) || manifest.diff_base.toLowerCase() !== rangeBase) {
    return { ok: false, reason: 'diff_base_mismatch' };
  }
  if (!validateManifestReaders(manifest.readers, rangeBase, manifestMb, manifest.diff_base)) {
    return { ok: false, reason: 'reader_diff_base_mismatch' };
  }
  return { ok: true, rangeBase, manifestMb };
}

function resolveAnchorPolicyRef(workdir: string, base: string, baseName: string, manifestMb: string, head: string, rangeBase: string, manifestBaseSha?: string): { ok: true; policyRef: string } | { ok: false; reason: string; policyRef?: string | null } {
  const baseRef = gitOut(workdir, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/remotes/origin/${baseName}^{commit}`])?.trim().toLowerCase()
    || gitOut(workdir, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${baseName}^{commit}`])?.trim().toLowerCase()
    || (SHA40_RE.test(base) ? gitOut(workdir, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${base}^{commit}`])?.trim().toLowerCase() : null)
    || null;
  if (!baseRef || !SHA40_RE.test(baseRef)) return { ok: false, reason: 'base_ref_unresolvable' };
  const headMb = gitOut(workdir, ['merge-base', '--end-of-options', baseRef, head])?.trim().toLowerCase() ?? null;
  const anchorMb = gitOut(workdir, ['merge-base', '--end-of-options', baseRef, rangeBase])?.trim().toLowerCase() ?? null;
  if (!headMb || !anchorMb || headMb !== manifestMb || anchorMb !== manifestMb) return { ok: false, reason: 'merge_base_mismatch' };
  if (rangeBase === head.toLowerCase() || gitOut(workdir, ['merge-base', '--is-ancestor', '--end-of-options', rangeBase, head]) === null) {
    return { ok: false, reason: 'range_base_not_strict_ancestor' };
  }
  let policyRef: string;
  if (typeof manifestBaseSha === 'string' && SHA40_RE.test(manifestBaseSha)) policyRef = manifestBaseSha.toLowerCase();
  else if (baseRef === manifestMb) policyRef = manifestMb;
  else {
    const anc = gitOut(workdir, ['merge-base', '--is-ancestor', '--end-of-options', manifestMb, baseRef]);
    const log = anc !== null ? gitOut(workdir, ['log', '-n', '1', '--format=%H', `${manifestMb}..${baseRef}`, '--', '.gstack/ship-policy.json', '.gstack/generated.json']) : null;
    if (log === null || log.trim() !== '') return { ok: false, reason: 'anchor_policy_drift' };
    policyRef = manifestMb;
  }
  const curKey = reviewPolicySemanticKey(workdir, baseRef);
  const anchorKey = policyRef === baseRef ? curKey : reviewPolicySemanticKey(workdir, policyRef);
  if (!curKey || !anchorKey || curKey !== anchorKey) return { ok: false, reason: 'anchor_policy_drift', policyRef };
  return { ok: true, policyRef };
}

/** Standalone verifier for a narrow_recheck manifest using the exact same anchor policy and deletion guard as the planner. */
export function verifyNarrowRecheckManifest(input: NarrowRecheckManifestInput): NarrowRecheckManifestResult {
  const env = input.env ?? process.env;
  const fail = (reason: string, policyRef: string | null = null, riskPaths: string[] = [], excluded: string[] = []): NarrowRecheckManifestResult => ({
    ok: false, reasons: [reason], policyRef, riskPaths, excluded, rangeRuntimeLines: null,
    deletionGuard: { allowScoped: false, reasons: [reason] },
  });
  const { workdir, head, base, manifest } = input;
  const baseName = base.replace(/^origin\//, '');
  const binding = validateManifestBindings(workdir, head, baseName, manifest);
  if (!binding.ok) return fail(binding.reason);
  const { rangeBase, manifestMb } = binding;
  const anchor = resolveAnchorPolicyRef(workdir, base, baseName, manifestMb, head, rangeBase, manifest.base_sha);
  if (!anchor.ok) return fail(anchor.reason, anchor.policyRef ?? null);
  const { policyRef } = anchor;

  const wholeCommit = collectCommit(workdir, policyRef, head);
  const priorCommit = collectCommit(workdir, policyRef, rangeBase);
  if (wholeCommit.errors.length || priorCommit.errors.length) return fail('collect_failed', policyRef);
  if (wholeCommit.mergeBase?.toLowerCase() !== manifestMb || priorCommit.mergeBase?.toLowerCase() !== manifestMb) {
    return fail('collect_merge_base_mismatch', policyRef);
  }
  const wholeGate = runGateSummary(workdir, env, [manifestMb, '--head', head]);
  const priorGate = runGateSummary(workdir, env, [manifestMb, '--head', rangeBase]);
  const wholePolicy = loadAnchorRangePolicy({
    root: workdir, policyRef, ref: base, rangeBase: manifestMb, rangeHead: head,
    commit: wholeCommit, gateTaggedPaths: wholeGate.paths, context: 'review-exact-head-clearing', builtExec: input.builtExec, vendoredFetch: true,
  });
  const priorPolicy = loadAnchorRangePolicy({
    root: workdir, policyRef, ref: base, rangeBase: manifestMb, rangeHead: rangeBase,
    commit: priorCommit, gateTaggedPaths: priorGate.paths, context: 'review-exact-head-clearing', builtExec: input.builtExec, vendoredFetch: true,
  });
  if (!wholePolicy.ok || !priorPolicy.ok) return fail(wholePolicy.reason ?? priorPolicy.reason ?? 'anchor_policy_unavailable', policyRef);

  const wholeScope = scopeMap(workdir, env, [manifestMb, '--head', head]);
  const priorScope = scopeMap(workdir, env, [manifestMb, '--head', rangeBase]);
  const wholeClassInput: ClassInput = {
    ...wholeCommit, scope: wholeScope, gateTagged: wholeGate.count,
    ...(wholePolicy.riskPaths.length ? { riskPaths: wholePolicy.riskPaths } : {}),
    ...(wholePolicy.excluded.size ? { excluded: wholePolicy.excluded } : {}),
  };
  const priorClassInput: ClassInput = {
    ...priorCommit, scope: priorScope, gateTagged: priorGate.count,
    ...(priorPolicy.riskPaths.length ? { riskPaths: priorPolicy.riskPaths } : {}),
    ...(priorPolicy.excluded.size ? { excluded: priorPolicy.excluded } : {}),
  };
  const wholeDepth = depthOfCommitInput(wholeClassInput);
  const priorDepth = depthOfCommitInput(priorClassInput);
  const wholeTargeted = targetedClasses({ ...wholeClassInput, scope: wholeScope, gateTagged: wholeGate.count });
  const priorTargeted = targetedClasses({ ...priorClassInput, scope: priorScope, gateTagged: priorGate.count });
  if (wholeGate.count === null || priorGate.count === null || wholeTargeted.errors.length > 0 || wholeTargeted.classes.length > 0 || priorTargeted.errors.length > 0 || priorTargeted.classes.length > 0) {
    return fail(
      wholeGate.count === null || priorGate.count === null ? 'gate_scan_unavailable' : 'whole_or_prior_targeted_risk',
      policyRef, wholePolicy.riskPaths, [...wholePolicy.excluded].sort(),
    );
  }
  const priorOutputs = priorCommit.registry.outputs ?? [];
  const curOutputs = wholeCommit.registry.outputs ?? [];
  const priorStampOnly = new Set(priorCommit.stampOnly ?? []);
  const curStampOnly = new Set(wholeCommit.stampOnly ?? []);
  const newlyUnexcluded = wholeCommit.paths.some(p => {
    const nowExcl = wholePolicy.excluded.has(p);
    const nowOut = curOutputs.length > 0 && matchesAny(curOutputs, p);
    return (priorPolicy.excluded.has(p) && !nowExcl)
      || (priorOutputs.length > 0 && matchesAny(priorOutputs, p) && !nowOut)
      || (priorStampOnly.has(p) && !curStampOnly.has(p) && !nowExcl && !nowOut)
      || (unconsumedData(priorCommit, p) && !unconsumedData(wholeCommit, p) && !nowExcl && !nowOut);
  });
  if (
    newlyUnexcluded
    || wholeDepth.errors.length > 0 || priorDepth.errors.length > 0
    || wholeDepth.class === 'gate' || priorDepth.class === 'gate'
    || wholeDepth.risk.length > 0 || priorDepth.risk.length > 0
    || wholeDepth.depth === 'full' || priorDepth.depth === 'full'
    || DEPTH_RANK[wholeDepth.depth] > DEPTH_RANK[priorDepth.depth]
    || CLASS_RANK[wholeDepth.class] > CLASS_RANK[priorDepth.class]
    || wholeDepth.risk.some(rc => !priorDepth.risk.includes(rc))
  ) {
    return fail(newlyUnexcluded ? 'newly_unexcluded_path' : 'whole_or_prior_escalated', policyRef, wholePolicy.riskPaths, [...wholePolicy.excluded].sort());
  }
  const priorPaths = new Set((gitOut(workdir, ['diff', '--name-only', '-z', '--end-of-options', manifestMb, rangeBase]) ?? '').split('\0').filter(Boolean));
  const rangeGate = runGateSummary(workdir, env, [rangeBase, '--head', head]);
  const rangeRes = verifyNarrowRecheckRange({
    root: workdir, policyRef, ref: base, rangeBase, rangeHead: head, priorPaths, wholeClassInput,
    stamps: new Set(), scope: scopeMap(workdir, env, [rangeBase, '--head', head]),
    gateTagged: rangeGate.count, gateTaggedPaths: rangeGate.paths,
    context: 'review-exact-head-clearing', builtExec: input.builtExec, vendoredFetch: true,
  });
  return {
    ok: rangeRes.ok, reasons: rangeRes.reasons, policyRef, riskPaths: wholePolicy.riskPaths,
    excluded: [...wholePolicy.excluded].sort(), rangeRuntimeLines: rangeRes.runtimeLines, deletionGuard: rangeRes.deletionGuard,
  };
}
