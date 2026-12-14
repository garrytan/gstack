/**
 * Advisory Tier-1 detector for subprocess-per-item loops (O(N) process spawns).
 *
 * Uses @babel/parser (linear O(N), zero ReDoS, zero LLM calls) over changed
 * TypeScript/JavaScript files to flag input-sized loops invoking subprocess
 * sinks directly, via proven same-file local wrappers (1-2 hops, including
 * promisify and curried factories), or via injected git/gh CLI runners passing
 * literal CLI subcommand arrays.
 *
 * Strictly advisory: findings always carry severity 'warn' and merge_veto: false.
 * Concurrent per-item spawns (Promise.all(items.map(...)), worker pools) still
 * create O(N) subprocesses and are flagged; only true batching (e.g. git cat-file
 * --batch --buffer, batched CLI flags, or a single invocation outside the loop)
 * clears the warning.
 */
import { parse as babelParse, type ParserPlugin } from '@babel/parser';
import * as fs from 'node:fs';
import { matchesAny } from '../../ship-policy';
import { isTestFile } from '../import-graph';
import type { DiffGuardInput, ParsedFileDiff } from './diff-guard';

export const REPLAY_SCHEMA_VERSION = 'subprocess-loop-replay.v1' as const;

export type SubprocessLoopKind =
  | 'for-of' | 'for-in' | 'for' | 'while' | 'do-while'
  | 'array-map' | 'array-forEach' | 'array-flatMap' | 'array-reduce' | 'array-filter'
  | 'promise-all-map' | 'worker-pool';

export interface SubprocessLoopFinding {
  path: string;
  file: string;
  line: number;
  column?: number;
  severity: 'warn';
  category: 'subprocess-loop';
  rule: 'subprocess-loop';
  symbol: string;
  loop_kind: SubprocessLoopKind;
  subprocess_callee: string;
  chain: string;
  batch_alternative: string;
  detail: string;
  concurrent?: boolean;
  waived?: { marker: 'diff-guard-ok'; reason: string };
}

export interface SubprocessLoopFileResult {
  findings: SubprocessLoopFinding[];
  waived: SubprocessLoopFinding[];
  explain: string[];
}

export interface SubprocessLoopDiffResult {
  findings: SubprocessLoopFinding[];
  waived: SubprocessLoopFinding[];
  explain: string[];
  filesScanned: number;
  elapsedMs: number;
}

export interface ReplayEvalFile {
  path: string;
  status: 'A' | 'M' | 'D' | 'R';
  renamed_from?: string;
  after_content: string;
  base_content?: string;
}

export interface ReplayEvalRequest {
  case_id?: string;
  unified_diff: string;
  files: ReplayEvalFile[];
  trailers?: { diff_guard_reason?: string; guardrail_change_reason?: string };
}

export interface ReplayEvalFinding {
  path: string;
  line: number;
  symbol: string;
  loop_kind: SubprocessLoopKind;
  subprocess_callee: string;
  batch_alternative: string;
  chain?: string;
  severity?: 'warn';
}

export interface ReplayEvalResponse {
  schema_version: typeof REPLAY_SCHEMA_VERSION;
  triggered: boolean;
  severity: 'warn';
  merge_veto: false;
  llm_calls: 0;
  elapsed_ms: number;
  findings: ReplayEvalFinding[];
  waived: Array<ReplayEvalFinding & { reason: string }>;
}

type DiffGuardSubprocessInput = Pick<DiffGuardInput, 'touched' | 'diffs' | 'afterFiles'> & {
  config?: DiffGuardInput['config'];
};

interface AstNode {
  type: string;
  start?: number | null;
  end?: number | null;
  loc?: { start: { line: number; column: number }; end: { line: number; column: number } } | null;
  [key: string]: unknown;
}

interface CommentToken {
  value: string;
  loc?: { start: { line: number }; end: { line: number } } | null;
}

interface CommandEvidence {
  bin?: string;
  args: string[];
  rawCallee: string;
  isBatch: boolean;
  hasChunkSpreadOrJoin: boolean;
  isAsyncSink: boolean;
}

interface SinkProof {
  sinkName: string;
  steps: string[];
  cmd: CommandEvidence;
}

interface LocalDef {
  kind: 'fn' | 'promisify' | 'factory-call' | 'small-array' | 'small-object' | 'small-number' | 'param' | 'class-or-obj' | 'other';
  name: string;
  node?: AstNode;
  sinkName?: string;
  factoryName?: string;
  numValue?: number;
  typeName?: string;
  methods?: Map<string, AstNode>;
  returnedFn?: AstNode;
  scope?: Scope;
}

interface Scope {
  parent: Scope | null;
  defs: Map<string, LocalDef>;
  ownerClass?: string;
  promiseAggVars?: Set<string>;
}

interface LoopFrame {
  kind: SubprocessLoopKind;
  headerLine: number;
  inputSized: boolean;
  concurrent: boolean;
  strideLoop: boolean;
  isWorkerOuter: boolean;
}

interface FileImports {
  cpNamespaces: Set<string>;
  subprocessImports: Map<string, { sink: string; isAsync: boolean }>;
  nonSubprocessImports: Set<string>;
  promisifyNames: Set<string>;
  utilNamespaces: Set<string>;
  hasChildProcessMention: boolean;
  hasAnyImport: boolean;
}

interface WalkCtx {
  file: string;
  imports: FileImports;
  commentLines: ReadonlyMap<number, string[]>;
  addedSet: ReadonlySet<number> | null;
  wrapperMemo: Map<AstNode, SinkProof | null>;
  findings: SubprocessLoopFinding[];
  waived: SubprocessLoopFinding[];
  explain: string[];
  seenKeys: Set<string>;
}

const JS_EXT_RE = /\.[cm]?[jt]sx?$/i;
const TSX_EXT_RE = /\.tsx$/i;
const TS_ONLY_EXT_RE = /\.[cm]?ts$/i;
const TEST_OR_FIXTURE_DIR_RE = /(?:^|\/)(?:test|tests|__tests__|fixtures|__fixtures__|testdata|golden|__snapshots__)\//;
const FAST_SINK_RE = /\b(?:spawnSync|execFileSync|execSync|execFile|execa|execaSync|execaCommand|child_process|childProcess|cross-spawn)\b|(?<!\.)\b(?:spawn|exec)\b|Bun\s*\.\s*(?:spawn|\$)|from\s*['"]bun['"]|\b(?:Git|GitRunner|GitFn|RunGit|ExecGit|Gh|GhRunner|GhFn|RunGh|ExecGh)\b|(?:^|[^\w$])(?:git|gitRun|runGit|execGit|gitCmd|gitExec|gitSync|gitAsync|gitBuffer|gitBuf|gh|ghRun|runGh|execGh|ghCmd|ghExec)\s*(?:<[^>]*>\s*)?\(/;
const FAST_LOOP_RE = /\b(?:for|while|do)\b|\.\s*(?:map|forEach|flatMap|reduce|reduceRight|filter|some|every|find)\s*\(|\bArray\s*\.\s*from\s*\(/;

const SMALL_FIXED_MAX = 8;
const MAX_WRAPPER_HOPS = 2;
const MIN_WAIVER_NON_WS = 10;
const INLINE_WAIVER_RE = /\bdiff-guard-ok:([^\n]*)$/;

const UNWRAP_TYPES = new Set([
  'TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression',
  'TSTypeAssertion', 'ParenthesizedExpression', 'AwaitExpression',
]);

const DIRECT_SYNC_SINKS = new Set(['spawnSync', 'execFileSync', 'execSync']);
const DIRECT_ASYNC_SINKS = new Set(['spawn', 'execFile', 'exec']);
const CP_METHODS = new Set(['spawnSync', 'execFileSync', 'execSync', 'spawn', 'execFile', 'exec']);
const EXECA_SYNC = new Set(['execaSync', 'execaCommandSync']);
const EXECA_ASYNC = new Set(['execa', 'execaCommand', '$']);

const ITER_METHODS = new Map<string, SubprocessLoopKind>([
  ['map', 'array-map'], ['forEach', 'array-forEach'], ['flatMap', 'array-flatMap'],
  ['reduce', 'array-reduce'], ['reduceRight', 'array-reduce'],
  ['filter', 'array-filter'], ['some', 'array-filter'], ['every', 'array-filter'], ['find', 'array-filter'],
]);

const PROMISE_AGG_METHODS = new Set(['all', 'allSettled', 'race', 'any']);
const EVENT_LISTENER_METHODS = new Set(['addEventListener', 'removeEventListener', 'on', 'once', 'off']);

const GIT_RUNNER_NAME_RE = /^(?:git|gitRun|runGit|execGit|gitCmd|gitExec|gitSync|gitAsync|gitBuffer|gitBuf)$/i;
const GH_RUNNER_NAME_RE = /^(?:gh|ghRun|runGh|execGh|ghCmd|ghExec)$/i;
const GIT_TYPE_RE = /^(?:Git|GitRunner|GitFn|RunGit|ExecGit)$/;
const GH_TYPE_RE = /^(?:Gh|GhRunner|GhFn|RunGh|ExecGh)$/;

const GIT_SUBCOMMANDS = new Set([
  'cat-file', 'show', 'log', 'rev-parse', 'rev-list', 'diff', 'diff-tree', 'diff-index', 'diff-files',
  'ls-tree', 'ls-files', 'ls-remote', 'merge-base', 'notes', 'blame', 'status', 'tag', 'check-ignore',
  'for-each-ref', 'hash-object', 'describe', 'symbolic-ref', 'config', 'fetch', 'push', 'add', 'rm',
  'mv', 'checkout', 'branch', 'commit', 'reset', 'stash', 'worktree', 'archive', 'grep', 'shortlog',
  'name-rev', 'verify-commit', 'verify-tag', 'update-ref', 'read-tree', 'write-tree', 'commit-tree',
  'mktree', 'pack-objects', 'unpack-objects', 'index-pack', 'fsck', 'count-objects', 'submodule',
  'cherry-pick', 'revert', 'rebase', 'merge', 'apply', 'merge-file', 'merge-tree', 'check-attr',
  'show-ref', 'var', 'format-patch', 'am', 'clean', 'clone', 'init', 'pull', 'remote',
]);

const GH_SUBCOMMANDS = new Set([
  'api', 'pr', 'run', 'issue', 'release', 'workflow', 'repo', 'cache', 'search', 'gist', 'auth', 'label',
]);

const GIT_GLOBAL_FLAGS_WITH_ARG = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env',
]);
const GIT_BATCH_FLAGS = new Set(['--batch', '--batch-check', '--batch-all-objects', '--batch-command', '--stdin-paths']);
const GIT_STDIN_BATCH_SUBCMDS = new Set(['check-ignore', 'rev-list', 'update-ref', 'pack-objects', 'diff-tree', 'cat-file', 'check-attr']);

const normPath = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '');
const nonWsLen = (s: string): number => s.replace(/\s+/g, '').length;

/** Whether a file path is a test file or fixture directory excluded from subprocess-loop warnings. */
export function isSubprocessLoopExcludedPath(filePath: string): boolean {
  const p = normPath(filePath);
  return TEST_OR_FIXTURE_DIR_RE.test(p) || isTestFile(p);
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

function parseDiffAddedLines(raw: string): Map<string, { path: string; oldPath?: string; binary?: boolean; addedLines: Set<number> }> {
  const out = new Map<string, { path: string; oldPath?: string; binary?: boolean; addedLines: Set<number> }>();
  let oldPath = '', newPath = '', newLine = 0, inHunk = false;
  let cur: { path: string; oldPath?: string; binary?: boolean; addedLines: Set<number> } | null = null;
  const ensure = () => {
    const key = newPath || oldPath;
    if (!key) return null;
    const entry = out.get(key) ?? { path: key, ...(oldPath && oldPath !== key ? { oldPath } : {}), addedLines: new Set<number>() };
    out.set(key, entry);
    return entry;
  };
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith('diff --git ')) { oldPath = ''; newPath = ''; cur = null; inHunk = false; continue; }
    if (line.startsWith('rename from ')) { oldPath = normPath(unquoteGitPath(line.slice(12))); continue; }
    if (line.startsWith('rename to ')) { newPath = normPath(unquoteGitPath(line.slice(10))); continue; }
    if (!inHunk && line.startsWith('Binary files ') && line.endsWith(' differ')) {
      const m = /^Binary files (.+) and (.+) differ$/.exec(line);
      if (m) {
        oldPath = m[1] === '/dev/null' ? oldPath : normPath(unquoteGitPath(m[1]!).replace(/^a\//, ''));
        newPath = m[2] === '/dev/null' ? newPath : normPath(unquoteGitPath(m[2]!).replace(/^b\//, ''));
        const entry = ensure();
        if (entry) entry.binary = true;
      }
      continue;
    }
    if (!inHunk && line.startsWith('--- ')) { oldPath = normPath(stripDiffPrefix(line, 'a/')); continue; }
    if (!inHunk && line.startsWith('+++ ')) { newPath = normPath(stripDiffPrefix(line, 'b/')); cur = ensure(); continue; }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) { newLine = Number(hunk[2]); inHunk = true; cur = cur ?? ensure(); continue; }
    if (!inHunk || !cur) continue;
    if (line.startsWith('+')) cur.addedLines.add(newLine++);
    else if (line.startsWith(' ')) newLine++;
    else if (!line.startsWith('-') && !line.startsWith('\\ ')) inHunk = false;
  }
  return out;
}

function parseJsTs(filePath: string, source: string): { program: AstNode; comments: CommentToken[] } | null {
  const base: ParserPlugin[] = TSX_EXT_RE.test(filePath) ? ['typescript', 'jsx'] : TS_ONLY_EXT_RE.test(filePath) ? ['typescript'] : ['jsx'];
  for (const plugins of [[...base, 'decorators-legacy'], [...base, 'decorators', 'decoratorAutoAccessors']] as ParserPlugin[][]) {
    try {
      const ast = babelParse(source, {
        sourceType: 'unambiguous',
        allowAwaitOutsideFunction: true,
        allowReturnOutsideFunction: true,
        allowUndeclaredExports: true,
        attachComment: false,
        errorRecovery: false,
        plugins,
      });
      return { program: ast.program as unknown as AstNode, comments: (ast.comments ?? []) as unknown as CommentToken[] };
    } catch { /* retry with alternate decorator plugin */ }
  }
  return null;
}

function unwrap(node: unknown): AstNode | null {
  let cur = node && typeof node === 'object' ? (node as AstNode) : null;
  while (cur && UNWRAP_TYPES.has(cur.type)) {
    cur = cur.expression && typeof cur.expression === 'object' ? (cur.expression as AstNode) : null;
  }
  return cur;
}

function idName(node: unknown): string | null {
  const n = unwrap(node);
  return n?.type === 'Identifier' && typeof n.name === 'string' ? n.name : null;
}

function propKeyName(key: unknown, computed: boolean): string | null {
  const n = key && typeof key === 'object' ? (key as AstNode) : null;
  if (!n || computed) return null;
  if (n.type === 'Identifier' && typeof n.name === 'string') return n.name;
  if (n.type === 'StringLiteral' && typeof n.value === 'string') return n.value;
  if (n.type === 'PrivateName') return idName(n.id) ? `#${idName(n.id)}` : null;
  return null;
}

function stringLiteralValue(node: unknown): string | null {
  const n = unwrap(node);
  if (!n) return null;
  if (n.type === 'StringLiteral' && typeof n.value === 'string') return n.value;
  if (n.type === 'TemplateLiteral') {
    const quasis = Array.isArray(n.quasis) ? (n.quasis as AstNode[]) : [];
    const exprs = Array.isArray(n.expressions) ? (n.expressions as AstNode[]) : [];
    if (exprs.length === 0 && quasis.length === 1) {
      const v = quasis[0]?.value as { cooked?: string; raw?: string } | undefined;
      return v?.cooked ?? v?.raw ?? null;
    }
  }
  return null;
}

function templateHeadTokens(node: unknown): string[] {
  const n = unwrap(node);
  if (!n) return [];
  if (n.type === 'StringLiteral' && typeof n.value === 'string') return n.value.trim().split(/\s+/).filter(Boolean).slice(0, 6);
  if (n.type === 'TemplateLiteral') {
    const q0 = (Array.isArray(n.quasis) ? (n.quasis as AstNode[])[0] : undefined)?.value as { cooked?: string; raw?: string } | undefined;
    return (q0?.cooked ?? q0?.raw ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 6);
  }
  return [];
}

function lookupDef(scope: Scope | null, name: string): LocalDef | null {
  for (let cur = scope; cur; cur = cur.parent) {
    const hit = cur.defs.get(name);
    if (hit) return hit;
  }
  return null;
}

function isPromiseAggVar(scope: Scope | null, name: string): boolean {
  for (let cur = scope; cur; cur = cur.parent) {
    if (cur.promiseAggVars?.has(name)) return true;
  }
  return false;
}

function numericLiteralValue(node: unknown, scope: Scope): number | null {
  const n = unwrap(node);
  if (!n) return null;
  if (n.type === 'NumericLiteral' && typeof n.value === 'number') return n.value;
  if (n.type === 'UnaryExpression' && n.operator === '-') {
    const inner = numericLiteralValue(n.argument, scope);
    return inner === null ? null : -inner;
  }
  if (n.type === 'Identifier' && typeof n.name === 'string') {
    const def = lookupDef(scope, n.name);
    if (def?.kind === 'small-number' && typeof def.numValue === 'number') return def.numValue;
  }
  return null;
}

function typeAnnotationName(idNode: AstNode | null | undefined): string | null {
  const ann = (idNode?.typeAnnotation as AstNode | undefined)?.typeAnnotation as AstNode | undefined;
  if (!ann || ann.type !== 'TSTypeReference') return null;
  const tn = ann.typeName as AstNode | undefined;
  if (tn?.type === 'Identifier' && typeof tn.name === 'string') return tn.name;
  return tn?.type === 'TSQualifiedName' ? idName(tn.right) : null;
}

const isSpawnSyncLocalModule = (spec: string): boolean => /(?:^|\/)(?:spawn|spawn[-_]sync|child[-_]process)(?:\.[cm]?[jt]s)?$/i.test(spec);

function analyzeImports(program: AstNode): FileImports {
  const res: FileImports = {
    cpNamespaces: new Set(), subprocessImports: new Map(), nonSubprocessImports: new Set(),
    promisifyNames: new Set(), utilNamespaces: new Set(), hasChildProcessMention: false, hasAnyImport: false,
  };
  const registerNamed = (src: string, imported: string, local: string) => {
    const isCp = src === 'node:child_process' || src === 'child_process';
    const isLocalSpawn = isSpawnSyncLocalModule(src);
    if ((isCp || isLocalSpawn) && CP_METHODS.has(imported)) {
      res.subprocessImports.set(local, { sink: imported, isAsync: DIRECT_ASYNC_SINKS.has(imported) });
    } else if (src === 'cross-spawn' && (imported === 'sync' || imported === 'spawn')) {
      res.subprocessImports.set(local, { sink: `cross-spawn.${imported}`, isAsync: imported !== 'sync' });
    } else if (src === 'execa' && (EXECA_SYNC.has(imported) || EXECA_ASYNC.has(imported))) {
      res.subprocessImports.set(local, { sink: imported, isAsync: EXECA_ASYNC.has(imported) });
    } else if (src === 'bun' && imported === '$') {
      res.subprocessImports.set(local, { sink: 'Bun.$', isAsync: true });
    } else if ((src === 'node:util' || src === 'util') && imported === 'promisify') {
      res.promisifyNames.add(local);
    } else {
      res.nonSubprocessImports.add(local);
    }
  };
  for (const stmt of Array.isArray(program.body) ? (program.body as AstNode[]) : []) {
    if (stmt.type === 'ImportDeclaration') {
      res.hasAnyImport = true;
      const src = stringLiteralValue(stmt.source);
      if (!src) continue;
      if (src === 'node:child_process' || src === 'child_process' || src === 'cross-spawn' || src === 'execa' || isSpawnSyncLocalModule(src)) {
        res.hasChildProcessMention = true;
      }
      if (stmt.importKind === 'type') continue;
      for (const sp of Array.isArray(stmt.specifiers) ? (stmt.specifiers as AstNode[]) : []) {
        const local = idName(sp.local);
        if (!local || sp.importKind === 'type') continue;
        if (sp.type === 'ImportNamespaceSpecifier') {
          if (src === 'node:child_process' || src === 'child_process') res.cpNamespaces.add(local);
          else if (src === 'node:util' || src === 'util') res.utilNamespaces.add(local);
        } else if (sp.type === 'ImportDefaultSpecifier') {
          if (src === 'node:child_process' || src === 'child_process') res.cpNamespaces.add(local);
          else if (src === 'cross-spawn') res.subprocessImports.set(local, { sink: 'cross-spawn', isAsync: true });
          else if (src === 'execa') res.subprocessImports.set(local, { sink: 'execa', isAsync: true });
          else if (src === 'node:util' || src === 'util') res.utilNamespaces.add(local);
          else res.nonSubprocessImports.add(local);
        } else if (sp.type === 'ImportSpecifier') {
          registerNamed(src, idName(sp.imported) ?? stringLiteralValue(sp.imported) ?? local, local);
        }
      }
    } else if (stmt.type === 'VariableDeclaration') {
      for (const d of Array.isArray(stmt.declarations) ? (stmt.declarations as AstNode[]) : []) {
        const init = unwrap(d.init);
        if (!init || init.type !== 'CallExpression' || idName(init.callee) !== 'require') continue;
        const src = stringLiteralValue(Array.isArray(init.arguments) ? init.arguments[0] : null);
        if (!src) continue;
        res.hasAnyImport = true;
        if (src === 'node:child_process' || src === 'child_process' || src === 'cross-spawn' || src === 'execa' || isSpawnSyncLocalModule(src)) {
          res.hasChildProcessMention = true;
        }
        const target = d.id as AstNode | undefined;
        if (target?.type === 'Identifier' && typeof target.name === 'string') {
          if (src === 'node:child_process' || src === 'child_process') res.cpNamespaces.add(target.name);
          else if (src === 'cross-spawn') res.subprocessImports.set(target.name, { sink: 'cross-spawn', isAsync: true });
          else if (src === 'node:util' || src === 'util') res.utilNamespaces.add(target.name);
        } else if (target?.type === 'ObjectPattern' && Array.isArray(target.properties)) {
          for (const p of target.properties as AstNode[]) {
            if (p.type !== 'ObjectProperty') continue;
            const imp = propKeyName(p.key, Boolean(p.computed)), loc = idName(p.value);
            if (imp && loc) registerNamed(src, imp, loc);
          }
        }
      }
    }
  }
  return res;
}

function isSmallLiteralObjectExpr(node: unknown, scope: Scope): boolean {
  const n = unwrap(node);
  if (!n) return false;
  if (n.type === 'ObjectExpression') {
    const props = Array.isArray(n.properties) ? (n.properties as AstNode[]) : [];
    return props.length <= SMALL_FIXED_MAX && !props.some(p => p.type === 'SpreadElement');
  }
  return n.type === 'Identifier' && typeof n.name === 'string' && lookupDef(scope, n.name)?.kind === 'small-object';
}

function isSmallLiteralArrayExpr(node: unknown, scope: Scope): boolean {
  const n = unwrap(node);
  if (!n) return false;
  if (n.type === 'ArrayExpression') {
    const els = Array.isArray(n.elements) ? (n.elements as Array<AstNode | null>) : [];
    return els.length <= SMALL_FIXED_MAX && !els.some(e => e?.type === 'SpreadElement');
  }
  if (n.type === 'ConditionalExpression') {
    return isSmallLiteralArrayExpr(n.consequent, scope) && isSmallLiteralArrayExpr(n.alternate, scope);
  }
  if (n.type === 'CallExpression' || n.type === 'OptionalCallExpression') {
    const callee = unwrap(n.callee);
    const args = Array.isArray(n.arguments) ? (n.arguments as AstNode[]) : [];
    if (callee?.type === 'MemberExpression') {
      const objName = idName(callee.object), prop = propKeyName(callee.property, Boolean(callee.computed));
      if (objName === 'Object' && prop === 'freeze' && args.length >= 1) return isSmallLiteralArrayExpr(args[0], scope);
      if (objName === 'Object' && (prop === 'keys' || prop === 'values' || prop === 'entries') && args.length >= 1) {
        return isSmallLiteralObjectExpr(args[0], scope);
      }
      if (prop === 'slice' && args.length === 2) {
        const a = numericLiteralValue(args[0], scope), b = numericLiteralValue(args[1], scope);
        if (a !== null && b !== null && a >= 0 && b >= a && b - a <= SMALL_FIXED_MAX) return true;
      }
      if (prop === 'filter' || prop === 'map' || prop === 'reverse' || prop === 'sort') return isSmallLiteralArrayExpr(callee.object, scope);
    }
  }
  if (n.type === 'NewExpression' && idName(n.callee) === 'Set') {
    const args = Array.isArray(n.arguments) ? (n.arguments as AstNode[]) : [];
    return args.length === 0 || isSmallLiteralArrayExpr(args[0], scope);
  }
  return n.type === 'Identifier' && typeof n.name === 'string' && lookupDef(scope, n.name)?.kind === 'small-array';
}

function extractReturnedFunction(fnNode: AstNode): AstNode | undefined {
  const body = unwrap(fnNode.body);
  if (!body) return undefined;
  if (body.type === 'ArrowFunctionExpression' || body.type === 'FunctionExpression') return body;
  if (body.type === 'BlockStatement' && Array.isArray(body.body)) {
    for (const stmt of body.body as AstNode[]) {
      if (stmt.type === 'ReturnStatement') {
        const arg = unwrap(stmt.argument);
        if (arg && (arg.type === 'ArrowFunctionExpression' || arg.type === 'FunctionExpression')) return arg;
      }
    }
  }
  return undefined;
}

function extractPromisifyTarget(init: AstNode, imports: FileImports): string | null {
  if (init.type !== 'CallExpression') return null;
  const callee = unwrap(init.callee), args = Array.isArray(init.arguments) ? (init.arguments as AstNode[]) : [];
  if (args.length < 1) return null;
  const cname = idName(callee);
  const isPromisify = (!!cname && (cname === 'promisify' || imports.promisifyNames.has(cname)))
    || (callee?.type === 'MemberExpression' && propKeyName(callee.property, Boolean(callee.computed)) === 'promisify'
      && (idName(callee.object) === 'util' || imports.utilNamespaces.has(idName(callee.object) ?? '')));
  if (!isPromisify) return null;
  const arg0 = unwrap(args[0]);
  const aName = idName(arg0);
  if (aName) return imports.subprocessImports.get(aName)?.sink ?? (CP_METHODS.has(aName) ? aName : null);
  if (arg0?.type === 'MemberExpression') {
    const obj = idName(arg0.object), prop = propKeyName(arg0.property, Boolean(arg0.computed));
    if (prop && CP_METHODS.has(prop) && obj && (imports.cpNamespaces.has(obj) || obj === 'child_process' || obj === 'childProcess')) {
      return `${obj}.${prop}`;
    }
  }
  return null;
}

function unwrapCallableInit(node: AstNode | null): AstNode | null {
  const cur = unwrap(node);
  if (!cur) return null;
  if (cur.type === 'ArrowFunctionExpression' || cur.type === 'FunctionExpression') return cur;
  if (cur.type === 'LogicalExpression' && (cur.operator === '??' || cur.operator === '||')) {
    return unwrapCallableInit(cur.right as AstNode | null) ?? unwrapCallableInit(cur.left as AstNode | null);
  }
  return null;
}

function collectPromiseAggVars(stmts: AstNode[]): Set<string> {
  const vars = new Set<string>();
  const scan = (node: unknown, depth = 0): void => {
    if (!node || typeof node !== 'object' || depth > 8) return;
    if (Array.isArray(node)) { for (const x of node) scan(x, depth + 1); return; }
    const n = node as AstNode;
    if (n.type === 'FunctionDeclaration' || n.type === 'ArrowFunctionExpression' || n.type === 'FunctionExpression') return;
    if (n.type === 'CallExpression') {
      const c = unwrap(n.callee);
      if (c?.type === 'MemberExpression' && idName(c.object) === 'Promise' && PROMISE_AGG_METHODS.has(propKeyName(c.property, Boolean(c.computed)) ?? '')) {
        for (const a of Array.isArray(n.arguments) ? (n.arguments as AstNode[]) : []) {
          const nm = idName(a);
          if (nm) vars.add(nm);
        }
      }
    }
    for (const [k, v] of Object.entries(n)) {
      if (k === 'loc' || k === 'start' || k === 'end' || k === 'type') continue;
      if (v && typeof v === 'object') scan(v, depth + 1);
    }
  };
  for (const s of stmts) scan(s, 0);
  return vars;
}

function collectScopeDefs(stmts: AstNode[], scope: Scope, imports: FileImports): void {
  const pVars = collectPromiseAggVars(stmts);
  if (pVars.size > 0) scope.promiseAggVars = pVars;
  for (const raw of stmts) {
    const stmt = (raw.type === 'ExportNamedDeclaration' || raw.type === 'ExportDefaultDeclaration') && raw.declaration
      ? (raw.declaration as AstNode) : raw;
    if (stmt.type === 'FunctionDeclaration') {
      const name = idName(stmt.id);
      if (name) scope.defs.set(name, { kind: 'fn', name, node: stmt, returnedFn: extractReturnedFunction(stmt), scope });
      continue;
    }
    if (stmt.type === 'ClassDeclaration') {
      const clsName = idName(stmt.id), members = (stmt.body as AstNode | undefined)?.body;
      if (clsName && Array.isArray(members)) {
        const methods = new Map<string, AstNode>();
        for (const m of members as AstNode[]) {
          const key = propKeyName(m.key, Boolean(m.computed));
          if (!key) continue;
          if (m.type === 'ClassMethod' || m.type === 'ClassPrivateMethod') methods.set(key, m);
          else if (m.type === 'ClassProperty' || m.type === 'ClassPrivateProperty') {
            const fn = unwrapCallableInit(m.value as AstNode | null);
            if (fn) methods.set(key, fn);
          }
        }
        scope.defs.set(clsName, { kind: 'class-or-obj', name: clsName, node: stmt, methods, scope });
      }
      continue;
    }
    if (stmt.type !== 'VariableDeclaration') continue;
    const isConst = stmt.kind === 'const';
    for (const d of Array.isArray(stmt.declarations) ? (stmt.declarations as AstNode[]) : []) {
      const name = idName(d.id);
      if (!name) continue;
      const init = unwrap(d.init);
      if (!init) { scope.defs.set(name, { kind: 'other', name, scope }); continue; }
      const callable = unwrapCallableInit(init);
      if (callable) { scope.defs.set(name, { kind: 'fn', name, node: callable, returnedFn: extractReturnedFunction(callable), scope }); continue; }
      const promSink = extractPromisifyTarget(init, imports);
      if (promSink) { scope.defs.set(name, { kind: 'promisify', name, sinkName: promSink, node: init, scope }); continue; }
      if (init.type === 'ObjectExpression' && Array.isArray(init.properties)) {
        const methods = new Map<string, AstNode>();
        for (const p of init.properties as AstNode[]) {
          const key = propKeyName(p.key, Boolean(p.computed));
          if (!key) continue;
          if (p.type === 'ObjectMethod') methods.set(key, p);
          else if (p.type === 'ObjectProperty') { const fn = unwrapCallableInit(p.value as AstNode | null); if (fn) methods.set(key, fn); }
        }
        if (methods.size > 0) { scope.defs.set(name, { kind: 'class-or-obj', name, node: init, methods, scope }); continue; }
        if (isConst && isSmallLiteralObjectExpr(init, scope)) { scope.defs.set(name, { kind: 'small-object', name, node: init, scope }); continue; }
      }
      if (isConst && isSmallLiteralArrayExpr(init, scope)) { scope.defs.set(name, { kind: 'small-array', name, node: init, scope }); continue; }
      if (isConst) {
        const num = numericLiteralValue(init, scope);
        if (num !== null) { scope.defs.set(name, { kind: 'small-number', name, numValue: num, node: init, scope }); continue; }
      }
      if (init.type === 'CallExpression' && idName(init.callee)) {
        scope.defs.set(name, { kind: 'factory-call', name, factoryName: idName(init.callee)!, node: init, scope }); continue;
      }
      if (init.type === 'NewExpression' && idName(init.callee)) {
        const clsDef = lookupDef(scope, idName(init.callee)!);
        if (clsDef?.kind === 'class-or-obj' && clsDef.methods) {
          scope.defs.set(name, { kind: 'class-or-obj', name, methods: clsDef.methods, node: init, scope }); continue;
        }
      }
      scope.defs.set(name, { kind: 'other', name, node: init, scope });
    }
  }
}

const RETRY_PARAM_RE = /^(?:max)?(?:retries|attempts|tries)$/i;

function collectParamDefs(params: unknown, scope: Scope): void {
  if (!Array.isArray(params)) return;
  for (const raw of params as AstNode[]) {
    const defaultVal = raw.type === 'AssignmentPattern' ? numericLiteralValue(raw.right, scope) : null;
    const p = raw.type === 'AssignmentPattern' ? (raw.left as AstNode) : raw.type === 'RestElement' ? (raw.argument as AstNode) : raw;
    if (!p) continue;
    if (p.type === 'Identifier' && typeof p.name === 'string') {
      if (defaultVal !== null && defaultVal >= 0 && defaultVal <= SMALL_FIXED_MAX && RETRY_PARAM_RE.test(p.name)) {
        scope.defs.set(p.name, { kind: 'small-number', name: p.name, numValue: defaultVal, scope });
      } else {
        scope.defs.set(p.name, { kind: 'param', name: p.name, typeName: typeAnnotationName(p) ?? undefined, scope });
      }
    } else if (p.type === 'ObjectPattern' && Array.isArray(p.properties)) {
      for (const prop of p.properties as AstNode[]) {
        if (prop.type !== 'ObjectProperty') continue;
        const val = prop.value as AstNode | undefined;
        const pDef = val?.type === 'AssignmentPattern' ? numericLiteralValue(val.right, scope) : null;
        const target = val?.type === 'AssignmentPattern' ? (val.left as AstNode) : val;
        const name = idName(target);
        if (name) {
          if (pDef !== null && pDef >= 0 && pDef <= SMALL_FIXED_MAX && RETRY_PARAM_RE.test(name)) {
            scope.defs.set(name, { kind: 'small-number', name, numValue: pDef, scope });
          } else {
            scope.defs.set(name, { kind: 'param', name, typeName: typeAnnotationName(target) ?? undefined, scope });
          }
        }
      }
    }
  }
}

function createFunctionScope(fnNode: AstNode, parent: Scope, imports: FileImports): Scope {
  const scope: Scope = { parent, defs: new Map(), ownerClass: parent.ownerClass };
  collectParamDefs(fnNode.params, scope);
  const body = fnNode.body as AstNode | undefined;
  if (body?.type === 'BlockStatement' && Array.isArray(body.body)) collectScopeDefs(body.body as AstNode[], scope, imports);
  return scope;
}

function extractArrayStrings(arrNode: AstNode): { literals: string[]; hasSpread: boolean; spreadVarNames: string[] } {
  const literals: string[] = [], spreadVarNames: string[] = [];
  let hasSpread = false;
  for (const el of Array.isArray(arrNode.elements) ? (arrNode.elements as Array<AstNode | null>) : []) {
    if (!el) continue;
    if (el.type === 'SpreadElement') {
      hasSpread = true;
      const arg = unwrap(el.argument), nm = idName(arg);
      if (nm) spreadVarNames.push(nm);
      else if (arg?.type === 'CallExpression' && (arg.callee as AstNode | undefined)?.type === 'MemberExpression') {
        if (propKeyName((arg.callee as AstNode).property, Boolean((arg.callee as AstNode).computed)) === 'slice') spreadVarNames.push('slice');
      }
      continue;
    }
    const lit = stringLiteralValue(el);
    if (lit !== null) literals.push(lit);
    else if (el.type === 'TemplateLiteral') {
      const head = templateHeadTokens(el);
      if (head.length) literals.push(head[0]!);
    }
  }
  return { literals, hasSpread, spreadVarNames };
}

function exprContainsJoinOrSlice(node: unknown, depth = 0): boolean {
  if (!node || typeof node !== 'object' || depth > 8) return false;
  if (Array.isArray(node)) return node.some(item => exprContainsJoinOrSlice(item, depth + 1));
  const n = node as AstNode;
  if (n.type === 'CallExpression' || n.type === 'OptionalCallExpression') {
    const callee = unwrap(n.callee);
    if (callee?.type === 'MemberExpression') {
      const prop = propKeyName(callee.property, Boolean(callee.computed));
      if (prop === 'join' || prop === 'slice') return true;
    }
  }
  for (const [k, v] of Object.entries(n)) {
    if (k === 'loc' || k === 'start' || k === 'end' || k === 'type') continue;
    if (v && typeof v === 'object' && exprContainsJoinOrSlice(v, depth + 1)) return true;
  }
  return false;
}

function hasStdinBatchJoin(optionsNode: unknown): boolean {
  const opts = unwrap(optionsNode);
  if (!opts || opts.type !== 'ObjectExpression' || !Array.isArray(opts.properties)) return false;
  return (opts.properties as AstNode[]).some(p => p.type === 'ObjectProperty' && propKeyName(p.key, Boolean(p.computed)) === 'input' && exprContainsJoinOrSlice(p.value));
}

function findGitSubcommand(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (GIT_GLOBAL_FLAGS_WITH_ARG.has(tok)) { i++; continue; }
    if (tok.startsWith('-')) continue;
    return tok;
  }
  return null;
}

function argsHaveBatchFlag(bin: string | undefined, args: readonly string[]): boolean {
  if (bin === 'xargs') return true;
  for (const a of args) if (GIT_BATCH_FLAGS.has(a) || a.startsWith('--batch-check=') || a.startsWith('--batch=')) return true;
  const sub = findGitSubcommand(args);
  return !!sub && GIT_STDIN_BATCH_SUBCMDS.has(sub) && args.includes('--stdin');
}

function extractCommandFromCall(call: AstNode, sinkName: string, isAsyncSink: boolean): CommandEvidence {
  if (call.type === 'TaggedTemplateExpression') {
    const toks = templateHeadTokens(call.quasi);
    const bin = toks[0], cmdArgs = toks.slice(1);
    return {
      bin, args: cmdArgs,
      rawCallee: `${sinkName}(${bin ? JSON.stringify(toks.join(' ')) : '...'})`,
      isBatch: argsHaveBatchFlag(bin, cmdArgs), hasChunkSpreadOrJoin: false, isAsyncSink: true,
    };
  }
  const args = Array.isArray(call.arguments) ? (call.arguments as AstNode[]) : [];
  const arg0 = unwrap(args[0]), arg1 = unwrap(args[1]), arg2 = unwrap(args[2]);
  let bin: string | undefined, cmdArgs: string[] = [], hasChunkSpreadOrJoin = false;

  if ((sinkName === 'Bun.spawn' || sinkName === 'Bun.spawnSync') && arg0) {
    if (arg0.type === 'ArrayExpression') {
      const ext = extractArrayStrings(arg0);
      bin = ext.literals[0]; cmdArgs = ext.literals.slice(1);
      hasChunkSpreadOrJoin = ext.hasSpread || hasStdinBatchJoin(arg1);
    } else if (arg0.type === 'ObjectExpression' && Array.isArray(arg0.properties)) {
      for (const p of arg0.properties as AstNode[]) {
        if (p.type === 'ObjectProperty' && propKeyName(p.key, Boolean(p.computed)) === 'cmd') {
          const val = unwrap(p.value);
          if (val?.type === 'ArrayExpression') {
            const ext = extractArrayStrings(val);
            bin = ext.literals[0]; cmdArgs = ext.literals.slice(1); hasChunkSpreadOrJoin = ext.hasSpread;
          }
        }
      }
      if (hasStdinBatchJoin(arg0)) hasChunkSpreadOrJoin = true;
    }
  } else if (/(?:^|\.)exec(?:Sync)?$|^execaCommand(?:Sync)?$/.test(sinkName)) {
    const toks = templateHeadTokens(arg0);
    bin = toks[0]; cmdArgs = toks.slice(1);
    hasChunkSpreadOrJoin = hasStdinBatchJoin(arg1);
  } else {
    bin = stringLiteralValue(arg0) ?? undefined;
    for (const a of args) {
      const u = unwrap(a);
      if (u?.type === 'ArrayExpression') {
        const ext = extractArrayStrings(u);
        cmdArgs = ext.literals;
        if (ext.hasSpread && ext.spreadVarNames.some(v => v === 'slice' || /chunk|batch|group|files|paths|oids|blobs/i.test(v))) {
          hasChunkSpreadOrJoin = true;
        }
        break;
      }
    }
    if (hasStdinBatchJoin(arg2) || hasStdinBatchJoin(arg1)) hasChunkSpreadOrJoin = true;
  }

  const argPreview = cmdArgs.length ? `, [${cmdArgs.slice(0, 2).map(a => `'${a}'`).join(', ')}${cmdArgs.length > 2 ? ', ...' : ''}]` : '';
  return {
    bin, args: cmdArgs,
    rawCallee: bin ? `${sinkName}('${bin}'${argPreview})` : `${sinkName}(...)`,
    isBatch: argsHaveBatchFlag(bin, cmdArgs), hasChunkSpreadOrJoin, isAsyncSink,
  };
}

function extractCallerArgs(call: AstNode): { bin?: string; args: string[]; stringArgs: string[]; hasSpread: boolean; hasJoin: boolean; argPreview: string } {
  const callArgs = Array.isArray(call.arguments) ? (call.arguments as AstNode[]) : [];
  let bin: string | undefined, args: string[] = [], hasSpread = false, hasJoin = false;
  const stringArgs: string[] = [];
  for (let i = 0; i < callArgs.length; i++) {
    const u = unwrap(callArgs[i]);
    if (!u) continue;
    if (u.type === 'ArrayExpression') {
      const ext = extractArrayStrings(u);
      args = ext.literals;
      if (ext.hasSpread && ext.spreadVarNames.some(v => v === 'slice' || /chunk|batch|group|files|paths|oids|blobs/i.test(v))) hasSpread = true;
    } else if (i === 0 && (u.type === 'StringLiteral' || u.type === 'TemplateLiteral')) {
      const toks = templateHeadTokens(u);
      if (toks.length) stringArgs.push(...toks);
      if (toks.length === 1 && !toks[0]!.startsWith('-')) bin = toks[0];
      else if (toks.length >= 2) { bin = toks[0]; if (!args.length) args = toks.slice(1); }
      else if (toks[0]?.startsWith('--batch') && !args.length) args = [toks[0]];
    } else if (u.type === 'StringLiteral' && typeof u.value === 'string') {
      stringArgs.push(u.value);
      if (u.value.startsWith('--batch') && !args.length) args = [u.value];
    } else if (u.type === 'ObjectExpression' && hasStdinBatchJoin(u)) {
      hasJoin = true;
    } else if (exprContainsJoinOrSlice(u)) {
      hasJoin = true;
    }
  }
  const previewList = args.length ? args : stringArgs;
  const argPreview = previewList.length ? `[${previewList.slice(0, 2).map(a => `'${a}'`).join(', ')}, ...]` : '...';
  return { bin, args, stringArgs, hasSpread, hasJoin, argPreview };
}

function mergeCommandEvidence(base: CommandEvidence, callerCall: AstNode): CommandEvidence {
  const caller = extractCallerArgs(callerCall);
  const bin = base.bin ?? caller.bin;
  const mergedArgs = caller.args.length ? [...caller.args, ...base.args] : base.args;
  return {
    bin, args: mergedArgs, rawCallee: base.rawCallee,
    isBatch: base.isBatch || argsHaveBatchFlag(bin, mergedArgs),
    hasChunkSpreadOrJoin: base.hasChunkSpreadOrJoin || caller.hasSpread || caller.hasJoin,
    isAsyncSink: base.isAsyncSink,
  };
}

function matchDirectSink(call: AstNode, scope: Scope, imports: FileImports): SinkProof | null {
  if (call.type === 'TaggedTemplateExpression') {
    const tag = unwrap(call.tag), tName = idName(tag);
    if ((tName && imports.subprocessImports.get(tName)?.sink === 'Bun.$')
      || (tag?.type === 'MemberExpression' && idName(tag.object) === 'Bun' && propKeyName(tag.property, Boolean(tag.computed)) === '$')) {
      const cmd = extractCommandFromCall(call, 'Bun.$', true);
      return { sinkName: 'Bun.$', steps: [cmd.rawCallee], cmd };
    }
    return null;
  }
  const callee = unwrap(call.callee);
  if (!callee) return null;
  if (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') {
    const objName = idName(callee.object), prop = propKeyName(callee.property, Boolean(callee.computed));
    if (!prop) return null;
    if (objName === 'Bun' && (prop === 'spawn' || prop === 'spawnSync')) {
      const cmd = extractCommandFromCall(call, `Bun.${prop}`, prop === 'spawn');
      return { sinkName: `Bun.${prop}`, steps: [cmd.rawCallee], cmd };
    }
    if (objName && (imports.cpNamespaces.has(objName) || objName === 'child_process' || objName === 'childProcess') && CP_METHODS.has(prop)) {
      const cmd = extractCommandFromCall(call, `${objName}.${prop}`, DIRECT_ASYNC_SINKS.has(prop));
      return { sinkName: `${objName}.${prop}`, steps: [cmd.rawCallee], cmd };
    }
    if (objName && imports.subprocessImports.get(objName)?.sink === 'cross-spawn' && prop === 'sync') {
      const cmd = extractCommandFromCall(call, `${objName}.sync`, false);
      return { sinkName: `${objName}.sync`, steps: [cmd.rawCallee], cmd };
    }
    if (prop === 'spawnSync' || prop === 'execFileSync' || prop === 'execSync' || prop === 'execFile') {
      if (objName && lookupDef(scope, objName)?.kind === 'class-or-obj') return null;
      const sinkName = objName ? `${objName}.${prop}` : prop;
      const cmd = extractCommandFromCall(call, sinkName, prop === 'execFile');
      return { sinkName, steps: [cmd.rawCallee], cmd };
    }
    return null;
  }
  const name = idName(callee);
  if (!name || lookupDef(scope, name)) return null;
  const imp = imports.subprocessImports.get(name);
  if (imp) { const cmd = extractCommandFromCall(call, imp.sink, imp.isAsync); return { sinkName: imp.sink, steps: [cmd.rawCallee], cmd }; }
  if (DIRECT_SYNC_SINKS.has(name) || name === 'execFile') {
    const cmd = extractCommandFromCall(call, name, name === 'execFile');
    return { sinkName: name, steps: [cmd.rawCallee], cmd };
  }
  if ((name === 'spawn' || name === 'exec') && !imports.nonSubprocessImports.has(name) && (imports.hasChildProcessMention || !imports.hasAnyImport)) {
    const cmd = extractCommandFromCall(call, name, true);
    return { sinkName: name, steps: [cmd.rawCallee], cmd };
  }
  return null;
}

function matchInjectedCliRunner(call: AstNode, scope: Scope): SinkProof | null {
  const callee = unwrap(call.callee);
  if (!callee) return null;
  let runnerName: string | null = null, displayCallee: string | null = null, typeName: string | undefined;
  if (callee.type === 'Identifier' && typeof callee.name === 'string') {
    const def = lookupDef(scope, callee.name);
    if (def && def.kind !== 'param') return null;
    runnerName = displayCallee = callee.name;
    typeName = def?.typeName;
  } else if (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') {
    const objName = idName(callee.object), prop = propKeyName(callee.property, Boolean(callee.computed));
    if (!prop) return null;
    if (objName && lookupDef(scope, objName)?.kind === 'class-or-obj' && lookupDef(scope, objName)?.methods?.has(prop)) return null;
    runnerName = prop;
    displayCallee = objName ? `${objName}.${prop}` : prop;
  } else return null;

  const isGitRunner = GIT_RUNNER_NAME_RE.test(runnerName) || (!!typeName && GIT_TYPE_RE.test(typeName));
  const isGhRunner = GH_RUNNER_NAME_RE.test(runnerName) || (!!typeName && GH_TYPE_RE.test(typeName));
  if (!isGitRunner && !isGhRunner) return null;
  const caller = extractCallerArgs(call);
  const cliArgs = caller.args.length ? caller.args : caller.stringArgs;
  if (!cliArgs.length) return null;
  const bin = isGitRunner ? 'git' : 'gh';
  const sub = isGitRunner ? findGitSubcommand(cliArgs) : cliArgs.find(a => !a.startsWith('-')) ?? null;
  if (!sub || (isGitRunner && !GIT_SUBCOMMANDS.has(sub)) || (isGhRunner && !GH_SUBCOMMANDS.has(sub))) return null;

  const label = `${displayCallee}(${caller.argPreview})`;
  const cmd: CommandEvidence = {
    bin, args: cliArgs, rawCallee: label,
    isBatch: argsHaveBatchFlag(bin, cliArgs),
    hasChunkSpreadOrJoin: caller.hasSpread || caller.hasJoin,
    isAsyncSink: /async/i.test(runnerName),
  };
  return { sinkName: label, steps: [label], cmd };
}

function resolveFunctionWrapper(
  fnNode: AstNode, fnScope: Scope, imports: FileImports,
  memo: Map<AstNode, SinkProof | null>, visiting: Set<AstNode>, depth: number,
): SinkProof | null {
  if (memo.has(fnNode)) return memo.get(fnNode) ?? null;
  if (visiting.has(fnNode) || depth > MAX_WRAPPER_HOPS) return null;
  visiting.add(fnNode);
  let found: SinkProof | null = null;
  const walk = (node: unknown, scope: Scope): void => {
    if (found || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const x of node) { walk(x, scope); if (found) return; } return; }
    const n = node as AstNode;
    if (n.type === 'FunctionDeclaration' || n.type === 'ClassDeclaration') return;
    if (n.type === 'VariableDeclarator' && unwrapCallableInit(n.init as AstNode | null)) return;
    if (n.type === 'BlockStatement' && n !== fnNode.body) {
      const child: Scope = { parent: scope, defs: new Map(), ownerClass: scope.ownerClass };
      if (Array.isArray(n.body)) collectScopeDefs(n.body as AstNode[], child, imports);
      for (const st of (n.body as AstNode[]) ?? []) { walk(st, child); if (found) return; }
      return;
    }
    if (n.type === 'CallExpression' || n.type === 'OptionalCallExpression' || n.type === 'TaggedTemplateExpression') {
      const resolved = resolveCallProof(n, scope, imports, memo, visiting, depth, true);
      if (resolved) { found = resolved; return; }
    }
    for (const [k, v] of Object.entries(n)) {
      if (k === 'loc' || k === 'start' || k === 'end' || k === 'type' || k === 'params') continue;
      if (v && typeof v === 'object') { walk(v, scope); if (found) return; }
    }
  };
  walk(fnNode.body, fnScope);
  visiting.delete(fnNode);
  if (depth === 1) memo.set(fnNode, found);
  return found;
}

function resolveDefToProof(
  def: LocalDef, call: AstNode | null, imports: FileImports,
  memo: Map<AstNode, SinkProof | null>, visiting: Set<AstNode>, depth: number,
): SinkProof | null {
  if (def.kind === 'promisify' && def.sinkName) {
    const cmd = call ? extractCommandFromCall(call, def.sinkName, true)
      : { args: [], rawCallee: `${def.sinkName}(...)`, isBatch: false, hasChunkSpreadOrJoin: false, isAsyncSink: true };
    return { sinkName: def.sinkName, steps: [`${def.name}(...)`, cmd.rawCallee], cmd };
  }
  if (depth >= MAX_WRAPPER_HOPS) return null;
  if (def.kind === 'factory-call' && def.factoryName && def.scope) {
    const fDef = lookupDef(def.scope, def.factoryName);
    if (fDef?.kind === 'fn' && fDef.returnedFn && fDef.scope) {
      const innerScope = createFunctionScope(fDef.returnedFn, createFunctionScope(fDef.node!, fDef.scope, imports), imports);
      const inner = resolveFunctionWrapper(fDef.returnedFn, innerScope, imports, memo, visiting, depth + 1);
      if (inner) return { sinkName: inner.sinkName, steps: [`${def.name}(...)`, ...inner.steps], cmd: call ? mergeCommandEvidence(inner.cmd, call) : inner.cmd };
    }
    return null;
  }
  if (def.kind === 'fn' && def.node && def.scope) {
    const inner = resolveFunctionWrapper(def.node, createFunctionScope(def.node, def.scope, imports), imports, memo, visiting, depth + 1);
    if (!inner) return null;
    const caller = call ? extractCallerArgs(call) : null;
    const label = caller?.args.length ? `${def.name}(${caller.argPreview})` : `${def.name}(...)`;
    return { sinkName: inner.sinkName, steps: [label, ...inner.steps], cmd: call ? mergeCommandEvidence(inner.cmd, call) : inner.cmd };
  }
  return null;
}

function resolveCallProof(
  call: AstNode, scope: Scope, imports: FileImports,
  memo: Map<AstNode, SinkProof | null>, visiting: Set<AstNode>, depth: number, allowInjected: boolean,
): SinkProof | null {
  const direct = matchDirectSink(call, scope, imports);
  if (direct) return direct;
  if (call.type === 'TaggedTemplateExpression') return null;
  const callee = unwrap(call.callee);
  if (!callee) return null;

  if (callee.type === 'Identifier' && typeof callee.name === 'string') {
    const def = lookupDef(scope, callee.name);
    if (def) {
      if (def.kind === 'param') return allowInjected ? matchInjectedCliRunner(call, scope) : null;
      return resolveDefToProof(def, call, imports, memo, visiting, depth);
    }
    return allowInjected ? matchInjectedCliRunner(call, scope) : null;
  }
  if (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') {
    const obj = unwrap(callee.object), prop = propKeyName(callee.property, Boolean(callee.computed));
    if (!prop) return null;
    if (obj?.type === 'ThisExpression' && scope.ownerClass && depth < MAX_WRAPPER_HOPS) {
      const clsDef = lookupDef(scope, scope.ownerClass);
      const mNode = clsDef?.methods?.get(prop);
      if (mNode && clsDef?.scope) {
        const fnScope = createFunctionScope(mNode, clsDef.scope, imports);
        fnScope.ownerClass = scope.ownerClass;
        const inner = resolveFunctionWrapper(mNode, fnScope, imports, memo, visiting, depth + 1);
        return inner ? { sinkName: inner.sinkName, steps: [`this.${prop}(...)`, ...inner.steps], cmd: mergeCommandEvidence(inner.cmd, call) } : null;
      }
    }
    const objName = idName(obj);
    if (objName && depth < MAX_WRAPPER_HOPS) {
      const objDef = lookupDef(scope, objName);
      if (objDef?.kind === 'class-or-obj' && objDef.methods?.has(prop)) {
        const inner = resolveFunctionWrapper(objDef.methods.get(prop)!, createFunctionScope(objDef.methods.get(prop)!, objDef.scope ?? scope, imports), imports, memo, visiting, depth + 1);
        return inner ? { sinkName: inner.sinkName, steps: [`${objName}.${prop}(...)`, ...inner.steps], cmd: mergeCommandEvidence(inner.cmd, call) } : null;
      }
    }
    return allowInjected ? matchInjectedCliRunner(call, scope) : null;
  }
  return null;
}

function classifyForStatement(node: AstNode, scope: Scope): { inputSized: boolean; strideLoop: boolean } {
  let initVar: string | null = null, initVal: number | null = null;
  const init = node.init as AstNode | null;
  if (init?.type === 'VariableDeclaration' && Array.isArray(init.declarations) && init.declarations.length === 1) {
    const d = (init.declarations as AstNode[])[0]!;
    initVar = idName(d.id); initVal = numericLiteralValue(d.init, scope);
  } else if (init?.type === 'AssignmentExpression' && init.operator === '=') {
    initVar = idName(init.left); initVal = numericLiteralValue(init.right, scope);
  }
  let strideLoop = false, step: number | null = null;
  const upd = unwrap(node.update);
  if (upd?.type === 'UpdateExpression') step = upd.operator === '++' ? 1 : upd.operator === '--' ? -1 : null;
  else if (upd?.type === 'AssignmentExpression' && (upd.operator === '+=' || upd.operator === '-=')) {
    const rhs = numericLiteralValue(upd.right, scope);
    if (rhs !== null) { step = upd.operator === '+=' ? rhs : -rhs; if (Math.abs(rhs) >= 2) strideLoop = true; }
    else if (/chunk|batch|stride|page|window|size/i.test(idName(upd.right) ?? '')) strideLoop = true;
  }
  const test = unwrap(node.test);
  if (initVar && initVal !== null && step && test?.type === 'BinaryExpression') {
    const op = String(test.operator ?? '');
    let bound: number | null = null, cmp = '';
    if (idName(test.left) === initVar) { bound = numericLiteralValue(test.right, scope); cmp = op; }
    else if (idName(test.right) === initVar) {
      bound = numericLiteralValue(test.left, scope);
      cmp = op === '<' ? '>' : op === '<=' ? '>=' : op === '>' ? '<' : op === '>=' ? '<=' : op;
    }
    if (bound !== null) {
      if (step > 0 && (cmp === '<' || cmp === '<=' || cmp === '!=' || cmp === '!==')) {
        const diff = bound - initVal + (cmp === '<=' ? 1 : 0);
        if (diff >= 0 && Math.ceil(diff / step) <= SMALL_FIXED_MAX) return { inputSized: false, strideLoop };
      }
      if (step < 0 && (cmp === '>' || cmp === '>=' || cmp === '!=' || cmp === '!==')) {
        const diff = initVal - bound + (cmp === '>=' ? 1 : 0);
        if (diff >= 0 && Math.ceil(diff / Math.abs(step)) <= SMALL_FIXED_MAX) return { inputSized: false, strideLoop };
      }
    }
  }
  return { inputSized: true, strideLoop };
}

function isDeadlinePollCond(test: AstNode | null): boolean {
  if (!test || test.type !== 'BinaryExpression') return false;
  const isNow = (n: unknown): boolean => {
    const u = unwrap(n);
    if (!u) return false;
    if (u.type === 'CallExpression') {
      const c = unwrap(u.callee);
      return idName(c) === 'now' || (c?.type === 'MemberExpression' && propKeyName(c.property, Boolean(c.computed)) === 'now');
    }
    return /deadline|expiresAt|timeoutAt/i.test(idName(u) ?? '');
  };
  return (isNow(test.left) && /deadline|end|until|timeout|limit/i.test(idName(test.right) ?? ''))
    || (isNow(test.right) && /deadline|end|until|timeout|limit/i.test(idName(test.left) ?? ''));
}

function isCollectionIterCond(test: AstNode | null, depth = 0): boolean {
  if (!test || depth > 6) return false;
  if (test.type === 'MemberExpression') {
    const p = propKeyName(test.property, Boolean(test.computed));
    if (p === 'length' || p === 'size' || p === 'shift' || p === 'pop' || p === 'next') return true;
  }
  for (const [k, v] of Object.entries(test)) {
    if (k === 'loc' || k === 'start' || k === 'end' || k === 'type') continue;
    if (v && typeof v === 'object' && isCollectionIterCond(v as AstNode, depth + 1)) return true;
  }
  return false;
}

function hasSmallConstantExitGuard(body: AstNode | null, scope: Scope): boolean {
  if (!body || body.type !== 'BlockStatement' || !Array.isArray(body.body)) return false;
  const checkBound = (expr: AstNode | null): boolean => {
    if (!expr) return false;
    if (expr.type === 'LogicalExpression' && expr.operator === '||') return checkBound(unwrap(expr.left)) || checkBound(unwrap(expr.right));
    if (expr.type === 'BinaryExpression' && (expr.operator === '>=' || expr.operator === '>' || expr.operator === '===' || expr.operator === '==')) {
      const rhs = numericLiteralValue(expr.right, scope);
      return rhs !== null && rhs >= 1 && rhs <= SMALL_FIXED_MAX;
    }
    return false;
  };
  for (const stmt of body.body as AstNode[]) {
    if (stmt.type !== 'IfStatement') continue;
    const cons = stmt.consequent as AstNode | undefined;
    const term = cons?.type === 'BreakStatement' || cons?.type === 'ReturnStatement'
      || (cons?.type === 'BlockStatement' && Array.isArray(cons.body)
        && (cons.body as AstNode[]).some(s => s.type === 'BreakStatement' || s.type === 'ReturnStatement'));
    if (term && checkBound(unwrap(stmt.test))) return true;
  }
  return false;
}

function isSmallWhileCounter(test: AstNode | null, scope: Scope, enclosingStmts: AstNode[] | null, loopNode: AstNode): boolean {
  if (!test) return false;
  if (isDeadlinePollCond(test)) return true;
  if (test.type !== 'BinaryExpression') return false;
  const op = String(test.operator ?? ''), rhs = numericLiteralValue(test.right, scope);
  if (rhs !== null && rhs >= 0 && rhs <= SMALL_FIXED_MAX && (op === '<' || op === '<=')) {
    const lhs = unwrap(test.left);
    if (lhs?.type === 'Identifier' || lhs?.type === 'UpdateExpression') return true;
  }
  if (op === '>' && rhs === 0 && enclosingStmts) {
    const lhs = unwrap(test.left);
    const name = lhs?.type === 'UpdateExpression' ? idName(lhs.argument) : idName(lhs);
    if (name) {
      for (const st of enclosingStmts) {
        if (st === loopNode) break;
        if (st.type === 'VariableDeclaration' && Array.isArray(st.declarations)) {
          for (const d of st.declarations as AstNode[]) {
            if (idName(d.id) === name) {
              const v = numericLiteralValue(d.init, scope);
              if (v !== null && v >= 0 && v <= SMALL_FIXED_MAX) return true;
            }
          }
        }
      }
    }
  }
  return false;
}

function containsInnerLoop(node: unknown, depth = 0): boolean {
  if (!node || typeof node !== 'object' || depth > 8) return false;
  if (Array.isArray(node)) return node.some(x => containsInnerLoop(x, depth + 1));
  const n = node as AstNode;
  if (n.type === 'WhileStatement' || n.type === 'DoWhileStatement' || n.type === 'ForStatement' || n.type === 'ForOfStatement' || n.type === 'ForInStatement') return true;
  if (n.type === 'FunctionDeclaration' || n.type === 'ClassDeclaration') return false;
  for (const [k, v] of Object.entries(n)) {
    if (k === 'loc' || k === 'start' || k === 'end' || k === 'type') continue;
    if (v && typeof v === 'object' && containsInnerLoop(v, depth + 1)) return true;
  }
  return false;
}

function blockAlwaysExitsLoop(stmts: AstNode[], fromIndex: number): boolean {
  for (let i = fromIndex; i < stmts.length; i++) {
    const t = stmts[i]!.type;
    if (t === 'ReturnStatement' || t === 'ThrowStatement' || t === 'BreakStatement') return true;
    if (t === 'ContinueStatement') return false;
  }
  return false;
}

function checkBatchAlternative(cmd: CommandEvidence, concurrent: boolean): string {
  const prefix = concurrent ? 'concurrent per-item spawning still launches O(N) subprocesses; ' : '';
  const bin = cmd.bin;
  const sub = bin === 'git' ? findGitSubcommand(cmd.args) : cmd.args.find(a => !a.startsWith('-')) ?? null;
  if (bin === 'git') {
    if (sub === 'cat-file') {
      const checkOnly = cmd.args.includes('-t') || cmd.args.includes('-s') || cmd.args.includes('-e');
      return checkOnly
        ? `${prefix}use git cat-file --batch-check --buffer (pipe newline-delimited object IDs to one invocation outside the loop)`
        : `${prefix}use git cat-file --batch --buffer (pipe newline-delimited object IDs to one invocation outside the loop)`;
    }
    if (sub === 'show') return `${prefix}use git cat-file --batch --buffer (or pass multiple refs to a single git show invocation outside the loop)`;
    if (sub === 'rev-parse') return `${prefix}use git cat-file --batch-check=%(objectname) or pass all refs to a single git rev-parse invocation outside the loop`;
    if (sub === 'log' || sub === 'rev-list') return `${prefix}fetch history in one git ${sub} invocation outside the loop (e.g. git ${sub} --stdin or pathspec batch) and index output in memory`;
    if (sub === 'ls-tree') return `${prefix}list entries in one git ls-tree -r -z invocation outside the loop and look up paths in memory`;
    if (sub === 'diff' || sub === 'diff-tree') return `${prefix}run one git ${sub} across all paths outside the loop and partition the output in memory`;
    if (sub === 'check-ignore') return `${prefix}pipe all paths to a single git check-ignore --stdin -z invocation outside the loop`;
    if (sub === 'hash-object') return `${prefix}pipe all paths to a single git hash-object --stdin-paths invocation outside the loop`;
    if (sub === 'update-ref') return `${prefix}apply all ref updates in one git update-ref --stdin transaction outside the loop`;
    if (sub === 'notes') return `${prefix}list notes once with git notes list and read all blobs via one git cat-file --batch --buffer call outside the loop`;
    if (sub === 'merge-base') return `${prefix}compute ancestry in one git rev-list / git for-each-ref --contains invocation outside the loop`;
    return sub
      ? `${prefix}batch items into one git ${sub} invocation (--batch, --stdin, or batched path/ref arguments) outside the loop`
      : `${prefix}batch git operations into a single invocation (e.g. git cat-file --batch --buffer or batched CLI flags) outside the loop`;
  }
  if (bin === 'gh') return `${prefix}batch queries via GraphQL or a single paginated gh listing outside the loop instead of spawning gh per item`;
  return `${prefix}batch items into a single subprocess invocation (via --batch, --stdin, or multi-argument CLI flags) outside the loop`;
}

function buildCommentLineMap(comments: readonly CommentToken[]): Map<number, string[]> {
  const map = new Map<number, string[]>();
  for (const c of comments) {
    if (!c.loc) continue;
    const lines = c.value.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const ln = c.loc.start.line + i;
      const arr = map.get(ln) ?? [];
      arr.push(lines[i]!);
      map.set(ln, arr);
    }
  }
  return map;
}

function checkInlineWaiver(
  commentLines: ReadonlyMap<number, string[]>, callLine: number, loopHeaderLine: number, addedLines: ReadonlySet<number> | null,
): { ok: true; reason: string } | { ok: false } | null {
  const candidates: number[] = [callLine];
  if (!addedLines || addedLines.has(callLine - 1)) candidates.push(callLine - 1);
  if (loopHeaderLine !== callLine) {
    candidates.push(loopHeaderLine);
    if (!addedLines || addedLines.has(loopHeaderLine - 1)) candidates.push(loopHeaderLine - 1);
  }
  const seen = new Set<number>();
  for (const ln of candidates) {
    if (ln < 1 || seen.has(ln)) continue;
    seen.add(ln);
    for (const text of commentLines.get(ln) ?? []) {
      const m = INLINE_WAIVER_RE.exec(text);
      if (!m) continue;
      const reason = m[1]!.replace(/\*\/\s*$/, '').trim();
      return (!reason || reason.startsWith('*') || nonWsLen(reason) < MIN_WAIVER_NON_WS) ? { ok: false } : { ok: true, reason };
    }
  }
  return null;
}

function nodeTouchesAddedLines(node: AstNode, addedLines: ReadonlySet<number> | null): boolean {
  if (!addedLines) return true;
  if (!node.loc) return false;
  for (let ln = node.loc.start.line; ln <= node.loc.end.line; ln++) if (addedLines.has(ln)) return true;
  return false;
}

function loopKindDisplay(kind: SubprocessLoopKind): string {
  switch (kind) {
    case 'for-of': return 'for..of';
    case 'for-in': return 'for..in';
    case 'do-while': return 'do..while';
    case 'array-map': return '.map';
    case 'array-forEach': return '.forEach';
    case 'array-flatMap': return '.flatMap';
    case 'array-reduce': return '.reduce';
    case 'array-filter': return '.filter';
    case 'promise-all-map': return 'Promise.all(.map)';
    case 'worker-pool': return 'worker-pool';
    default: return kind;
  }
}

function emitFinding(ctx: WalkCtx, callNode: AstNode, proof: SinkProof, loops: readonly LoopFrame[], enclosingSymbol: string): void {
  const inputLoops = loops.filter(l => l.inputSized);
  if (inputLoops.length === 0 || !nodeTouchesAddedLines(callNode, ctx.addedSet) || proof.cmd.isBatch) return;
  const innerLoop = inputLoops[inputLoops.length - 1]!;
  if (innerLoop.strideLoop && proof.cmd.hasChunkSpreadOrJoin) return;

  const line = callNode.loc?.start.line ?? 1;
  const column = callNode.loc?.start.column ?? 0;
  const key = `${line}:${column}`;
  if (ctx.seenKeys.has(key)) return;
  ctx.seenKeys.add(key);

  let effectiveKind = innerLoop.kind;
  let concurrent = loops.some(l => l.concurrent) || (effectiveKind === 'array-map' && proof.cmd.isAsyncSink);
  if (effectiveKind === 'while' && (loops.some(l => l.isWorkerOuter) || /worker/i.test(enclosingSymbol))) {
    effectiveKind = 'worker-pool';
    concurrent = true;
  }

  const waiver = checkInlineWaiver(ctx.commentLines, line, innerLoop.headerLine, ctx.addedSet);
  const subprocessCallee = proof.steps.join(' -> ');
  const chain = `${loopKindDisplay(effectiveKind)} -> ${subprocessCallee}`;
  const alternative = checkBatchAlternative(proof.cmd, concurrent);
  const shortWaiverNote = waiver && !waiver.ok ? ' (diff-guard-ok needs a reason >=10 chars)' : '';
  const finding: SubprocessLoopFinding = {
    path: ctx.file, file: ctx.file, line, column, severity: 'warn',
    category: 'subprocess-loop', rule: 'subprocess-loop',
    symbol: enclosingSymbol, loop_kind: effectiveKind, subprocess_callee: subprocessCallee,
    chain, batch_alternative: alternative,
    detail: `${chain} in ${enclosingSymbol} — ${alternative}${shortWaiverNote}`,
    ...(concurrent ? { concurrent: true } : {}),
  };
  if (waiver && waiver.ok) {
    ctx.waived.push({ ...finding, waived: { marker: 'diff-guard-ok', reason: waiver.reason } });
    ctx.explain.push(`diff-guard: ${ctx.file}:${line} subprocess-loop waived: ${waiver.reason}`);
  } else {
    ctx.findings.push(finding);
  }
}

function walkCallExpression(
  ctx: WalkCtx, n: AstNode, scope: Scope, loops: LoopFrame[], enclosingSymbol: string, parentStmts: AstNode[] | null, inPromiseAgg: boolean,
): void {
  const callee = unwrap(n.callee), args = Array.isArray(n.arguments) ? (n.arguments as AstNode[]) : [];
  const line = n.loc?.start.line ?? 1;

  if (callee?.type === 'MemberExpression' && idName(callee.object) === 'Promise' && PROMISE_AGG_METHODS.has(propKeyName(callee.property, Boolean(callee.computed)) ?? '')) {
    for (const a of args) walkAst(ctx, a, scope, loops, enclosingSymbol, parentStmts, true);
    return;
  }

  if (callee?.type === 'MemberExpression' && idName(callee.object) === 'Array' && propKeyName(callee.property, Boolean(callee.computed)) === 'from' && args.length >= 2) {
    const target = unwrap(args[0]), cb = unwrap(args[1]);
    let smallFixed = isSmallLiteralArrayExpr(target, scope), isWorkerOuter = false;
    if (target?.type === 'ObjectExpression' && Array.isArray(target.properties)) {
      for (const p of target.properties as AstNode[]) {
        if (p.type === 'ObjectProperty' && propKeyName(p.key, Boolean(p.computed)) === 'length') {
          const lenVal = numericLiteralValue(p.value, scope);
          if (lenVal !== null && lenVal <= SMALL_FIXED_MAX) { smallFixed = true; isWorkerOuter = true; }
          else if (cb && containsInnerLoop(cb.body)) isWorkerOuter = true;
        }
      }
    }
    walkAst(ctx, target, scope, loops, enclosingSymbol, parentStmts, false);
    const frame: LoopFrame = {
      kind: inPromiseAgg ? 'promise-all-map' : 'array-map', headerLine: line,
      inputSized: !smallFixed && !isWorkerOuter, concurrent: inPromiseAgg || Boolean(cb?.async), strideLoop: false, isWorkerOuter,
    };
    if (cb && (cb.type === 'ArrowFunctionExpression' || cb.type === 'FunctionExpression')) {
      walkAst(ctx, cb.body, createFunctionScope(cb, scope, ctx.imports), [...loops, frame], enclosingSymbol, null, false);
    } else if (cb && frame.inputSized) {
      const proof = resolveCallProof({ type: 'CallExpression', callee: cb, arguments: [], loc: n.loc }, scope, ctx.imports, ctx.wrapperMemo, new Set(), 0, false);
      if (proof) emitFinding(ctx, n, proof, [...loops, frame], enclosingSymbol);
    }
    return;
  }

  if (callee && (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression')) {
    const prop = propKeyName(callee.property, Boolean(callee.computed));
    if (prop && EVENT_LISTENER_METHODS.has(prop)) { walkAst(ctx, callee.object, scope, loops, enclosingSymbol, parentStmts, false); return; }
    const iterKind = prop ? ITER_METHODS.get(prop) : undefined;
    if (iterKind && args.length >= 1) {
      walkAst(ctx, callee.object, scope, loops, enclosingSymbol, parentStmts, false);
      const cb = unwrap(args[0]);
      const isPromiseMap = inPromiseAgg && (iterKind === 'array-map' || iterKind === 'array-flatMap');
      const frame: LoopFrame = {
        kind: isPromiseMap ? 'promise-all-map' : iterKind, headerLine: line,
        inputSized: !isSmallLiteralArrayExpr(callee.object, scope),
        concurrent: isPromiseMap || Boolean(cb?.async), strideLoop: false, isWorkerOuter: false,
      };
      if (cb && (cb.type === 'ArrowFunctionExpression' || cb.type === 'FunctionExpression')) {
        walkAst(ctx, cb.body, createFunctionScope(cb, scope, ctx.imports), [...loops, frame], enclosingSymbol, null, false);
      } else if (cb && frame.inputSized) {
        const targetExpr = (cb.type === 'CallExpression' && (cb.callee as AstNode | undefined)?.type === 'MemberExpression'
          && propKeyName((cb.callee as AstNode).property, Boolean((cb.callee as AstNode).computed)) === 'bind')
          ? (unwrap((cb.callee as AstNode).object) ?? cb) : cb;
        const proof = resolveCallProof({ type: 'CallExpression', callee: targetExpr, arguments: [], loc: n.loc }, scope, ctx.imports, ctx.wrapperMemo, new Set(), 0, false);
        if (proof) emitFinding(ctx, n, proof, [...loops, frame], enclosingSymbol);
      }
      for (let i = 1; i < args.length; i++) walkAst(ctx, args[i], scope, loops, enclosingSymbol, parentStmts, false);
      return;
    }
  }

  if (loops.some(l => l.inputSized)) {
    const proof = resolveCallProof(n, scope, ctx.imports, ctx.wrapperMemo, new Set(), 0, true);
    if (proof) {
      emitFinding(ctx, n, proof, loops, enclosingSymbol);
      for (const a of args) walkAst(ctx, a, scope, loops, enclosingSymbol, parentStmts, false);
      return;
    }
  }

  walkAst(ctx, callee, scope, loops, enclosingSymbol, parentStmts, false);
  const cName = idName(callee);
  const isLimiter = (!!cName && /limit|pool|queue|throttle|semaphore|schedule|enqueue/i.test(cName))
    || (callee?.type === 'MemberExpression' && /run|add|push|enqueue|schedule|exec|limit/i.test(propKeyName(callee.property, Boolean(callee.computed)) ?? '')
      && /pool|queue|limit|tasks|workers|semaphore/i.test(idName(callee.object) ?? ''));
  const argLoops = isLimiter && loops.some(l => l.inputSized)
    ? loops.map((l, idx) => idx === loops.length - 1 ? { ...l, concurrent: true } : l) : loops;
  for (const a of args) {
    const u = unwrap(a);
    if (u && (u.type === 'ArrowFunctionExpression' || u.type === 'FunctionExpression')) {
      walkAst(ctx, u.body, createFunctionScope(u, scope, ctx.imports), argLoops, enclosingSymbol, null, false);
    } else {
      walkAst(ctx, a, scope, argLoops, enclosingSymbol, parentStmts, false);
    }
  }
}

const IMPERATIVE_LOOPS = new Set<SubprocessLoopKind>(['for', 'for-of', 'for-in', 'while', 'do-while', 'worker-pool']);

function walkAst(
  ctx: WalkCtx, node: unknown, scope: Scope, loops: LoopFrame[], enclosingSymbol: string, parentStmts: AstNode[] | null, inPromiseAgg: boolean, inIfBranch = false,
): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const x of node) walkAst(ctx, x, scope, loops, enclosingSymbol, parentStmts, inPromiseAgg); return; }
  const n = node as AstNode, line = n.loc?.start.line ?? 1;

  if (n.type === 'BlockStatement' && Array.isArray(n.body)) {
    const child: Scope = { parent: scope, defs: new Map(), ownerClass: scope.ownerClass };
    const stmts = n.body as AstNode[];
    collectScopeDefs(stmts, child, ctx.imports);
    const innermost = loops.at(-1);
    const canEarlyExit = inIfBranch && !!innermost && IMPERATIVE_LOOPS.has(innermost.kind);
    for (let i = 0; i < stmts.length; i++) {
      // A straight-line if-branch inside an imperative loop that unconditionally returns/throws/breaks executes at most once.
      const stLoops = canEarlyExit && blockAlwaysExitsLoop(stmts, i) ? [] : loops;
      walkAst(ctx, stmts[i], child, stLoops, enclosingSymbol, stmts, false);
    }
    return;
  }
  if (n.type === 'IfStatement') {
    walkAst(ctx, n.test, scope, loops, enclosingSymbol, parentStmts, false);
    const walkBranch = (b: unknown) => {
      const u = b && typeof b === 'object' ? (b as AstNode) : null;
      if (!u) return;
      if (u.type === 'BlockStatement') walkAst(ctx, u, scope, loops, enclosingSymbol, null, false, true);
      else walkAst(ctx, u, scope, loops, enclosingSymbol, parentStmts, false);
    };
    walkBranch(n.consequent);
    walkBranch(n.alternate);
    return;
  }
  if (n.type === 'FunctionDeclaration') {
    walkAst(ctx, n.body, createFunctionScope(n, scope, ctx.imports), [], idName(n.id) ?? enclosingSymbol, null, false);
    return;
  }
  if (n.type === 'ClassDeclaration' || n.type === 'ClassExpression') {
    const clsName = idName(n.id) ?? enclosingSymbol;
    const clsScope: Scope = { parent: scope, defs: new Map(), ownerClass: clsName };
    for (const m of Array.isArray((n.body as AstNode | undefined)?.body) ? ((n.body as AstNode).body as AstNode[]) : []) {
      const key = propKeyName(m.key, Boolean(m.computed)) ?? '<member>';
      if (m.type === 'ClassMethod' || m.type === 'ClassPrivateMethod') {
        walkAst(ctx, m.body, createFunctionScope(m, clsScope, ctx.imports), [], `${clsName}.${key}`, null, false);
      } else if (m.type === 'ClassProperty' || m.type === 'ClassPrivateProperty') {
        const fn = unwrapCallableInit(m.value as AstNode | null);
        if (fn) walkAst(ctx, fn.body, createFunctionScope(fn, clsScope, ctx.imports), [], `${clsName}.${key}`, null, false);
        else walkAst(ctx, m.value, clsScope, [], `${clsName}.${key}`, null, false);
      }
    }
    return;
  }
  if (n.type === 'VariableDeclarator') {
    const varName = idName(n.id), fn = unwrapCallableInit(n.init as AstNode | null);
    if (fn) { walkAst(ctx, fn.body, createFunctionScope(fn, scope, ctx.imports), [], varName ?? enclosingSymbol, null, false); return; }
    const nextAgg = !!varName && isPromiseAggVar(scope, varName);
    walkAst(ctx, n.init, scope, loops, varName && enclosingSymbol === '<module>' ? varName : enclosingSymbol, parentStmts, nextAgg);
    return;
  }
  if (n.type === 'ObjectProperty') {
    const key = propKeyName(n.key, Boolean(n.computed)), fn = unwrapCallableInit(n.value as AstNode | null);
    if (fn) {
      walkAst(ctx, fn.body, createFunctionScope(fn, scope, ctx.imports), [], key ? (enclosingSymbol === '<module>' ? key : `${enclosingSymbol}.${key}`) : enclosingSymbol, null, false);
      return;
    }
    walkAst(ctx, n.value, scope, loops, enclosingSymbol, parentStmts, false);
    return;
  }
  if (n.type === 'ObjectMethod') {
    const key = propKeyName(n.key, Boolean(n.computed)) ?? '<method>';
    walkAst(ctx, n.body, createFunctionScope(n, scope, ctx.imports), [], enclosingSymbol === '<module>' ? key : `${enclosingSymbol}.${key}`, null, false);
    return;
  }
  if (n.type === 'ForOfStatement') {
    walkAst(ctx, n.right, scope, loops, enclosingSymbol, parentStmts, false);
    walkAst(ctx, n.body, scope, [...loops, { kind: 'for-of', headerLine: line, inputSized: !isSmallLiteralArrayExpr(n.right, scope), concurrent: false, strideLoop: false, isWorkerOuter: false }], enclosingSymbol, parentStmts, false);
    return;
  }
  if (n.type === 'ForInStatement') {
    walkAst(ctx, n.right, scope, loops, enclosingSymbol, parentStmts, false);
    walkAst(ctx, n.body, scope, [...loops, { kind: 'for-in', headerLine: line, inputSized: !isSmallLiteralObjectExpr(n.right, scope), concurrent: false, strideLoop: false, isWorkerOuter: false }], enclosingSymbol, parentStmts, false);
    return;
  }
  if (n.type === 'ForStatement') {
    const { inputSized, strideLoop } = classifyForStatement(n, scope);
    const loopScope: Scope = { parent: scope, defs: new Map(), ownerClass: scope.ownerClass };
    if (n.init && (n.init as AstNode).type === 'VariableDeclaration') collectScopeDefs([n.init as AstNode], loopScope, ctx.imports);
    walkAst(ctx, n.init, loopScope, loops, enclosingSymbol, parentStmts, false);
    walkAst(ctx, n.body, loopScope, [...loops, { kind: 'for', headerLine: line, inputSized, concurrent: false, strideLoop, isWorkerOuter: !inputSized }], enclosingSymbol, parentStmts, false);
    return;
  }
  if (n.type === 'WhileStatement' || n.type === 'DoWhileStatement') {
    const test = unwrap(n.test);
    const small = isSmallWhileCounter(test, scope, parentStmts, n) || (!isCollectionIterCond(test) && hasSmallConstantExitGuard(n.body as AstNode | null, scope));
    walkAst(ctx, n.body, scope, [...loops, { kind: n.type === 'WhileStatement' ? 'while' : 'do-while', headerLine: line, inputSized: !small, concurrent: false, strideLoop: false, isWorkerOuter: false }], enclosingSymbol, parentStmts, false);
    return;
  }
  if (n.type === 'TaggedTemplateExpression') {
    if (loops.some(l => l.inputSized)) {
      const proof = resolveCallProof(n, scope, ctx.imports, ctx.wrapperMemo, new Set(), 0, true);
      if (proof) emitFinding(ctx, n, proof, loops, enclosingSymbol);
    }
    walkAst(ctx, n.quasi, scope, loops, enclosingSymbol, parentStmts, false);
    return;
  }
  if (n.type === 'CallExpression' || n.type === 'OptionalCallExpression') {
    walkCallExpression(ctx, n, scope, loops, enclosingSymbol, parentStmts, inPromiseAgg);
    return;
  }
  if (n.type === 'NewExpression') {
    const isProm = idName(n.callee) === 'Promise';
    for (const a of Array.isArray(n.arguments) ? (n.arguments as AstNode[]) : []) {
      const u = unwrap(a);
      if (isProm && u && (u.type === 'ArrowFunctionExpression' || u.type === 'FunctionExpression')) {
        walkAst(ctx, u.body, createFunctionScope(u, scope, ctx.imports), loops, enclosingSymbol, null, false);
      } else walkAst(ctx, a, scope, loops, enclosingSymbol, parentStmts, false);
    }
    return;
  }
  if (n.type === 'ArrowFunctionExpression' || n.type === 'FunctionExpression') {
    walkAst(ctx, n.body, createFunctionScope(n, scope, ctx.imports), loops, enclosingSymbol, null, false);
    return;
  }
  for (const [k, v] of Object.entries(n)) {
    if (k === 'loc' || k === 'start' || k === 'end' || k === 'type') continue;
    if (v && typeof v === 'object') walkAst(ctx, v, scope, loops, enclosingSymbol, parentStmts, inPromiseAgg);
  }
}

function addedLinesHaveCallOrTemplate(source: string, addedSet: ReadonlySet<number>): boolean {
  const lines = source.split(/\r?\n/);
  for (const ln of addedSet) {
    const text = lines[ln - 1];
    if (text && (text.includes('(') || text.includes('`'))) return true;
  }
  return false;
}

/**
 * Scan one post-change JS/TS file for subprocess-per-item loops, scoped strictly
 * to `addedLines` when provided (pass `null` to scan the entire file).
 */
export function scanSubprocessLoopsInFile(params: {
  file: string;
  source: string;
  addedLines: ReadonlySet<number> | ReadonlyMap<number, string> | null;
}): SubprocessLoopFileResult {
  const file = normPath(params.file);
  if (!JS_EXT_RE.test(file) || isSubprocessLoopExcludedPath(file)) return { findings: [], waived: [], explain: [] };
  const addedSet: ReadonlySet<number> | null = params.addedLines === null
    ? null
    : 'get' in params.addedLines ? new Set(params.addedLines.keys()) : params.addedLines;
  if (addedSet && addedSet.size === 0) return { findings: [], waived: [], explain: [] };
  if (!FAST_SINK_RE.test(params.source) || !FAST_LOOP_RE.test(params.source)) return { findings: [], waived: [], explain: [] };
  if (addedSet && !addedLinesHaveCallOrTemplate(params.source, addedSet)) return { findings: [], waived: [], explain: [] };

  const parsed = parseJsTs(file, params.source);
  if (!parsed) return { findings: [], waived: [], explain: [] };

  const imports = analyzeImports(parsed.program);
  const rootScope: Scope = { parent: null, defs: new Map() };
  const topStmts = Array.isArray(parsed.program.body) ? (parsed.program.body as AstNode[]) : [];
  collectScopeDefs(topStmts, rootScope, imports);

  const ctx: WalkCtx = {
    file, imports, commentLines: buildCommentLineMap(parsed.comments),
    addedSet, wrapperMemo: new Map(), findings: [], waived: [], explain: [], seenKeys: new Set(),
  };
  for (const st of topStmts) walkAst(ctx, st, rootScope, [], '<module>', topStmts, false);

  ctx.findings.sort((a, b) => a.line - b.line || (a.column ?? 0) - (b.column ?? 0));
  ctx.waived.sort((a, b) => a.line - b.line || (a.column ?? 0) - (b.column ?? 0));
  return { findings: ctx.findings, waived: ctx.waived, explain: ctx.explain };
}

/**
 * Scan a unified diff for subprocess-per-item loops using a read-only file reader.
 * Zero LLM calls, deterministic linear AST scan, strictly advisory severity 'warn'.
 */
export function scanSubprocessLoopsInDiff(
  diffText: string,
  readFile: (filePath: string) => string | null,
  opts?: { allow?: readonly string[] },
): SubprocessLoopDiffResult {
  const t0 = performance.now();
  const parsed = parseDiffAddedLines(diffText);
  const findings: SubprocessLoopFinding[] = [], waived: SubprocessLoopFinding[] = [], explain: string[] = [];
  const allow = opts?.allow ?? [];
  let filesScanned = 0;

  for (const [rawKey, entry] of parsed) {
    const file = normPath(rawKey);
    if (entry.binary || entry.addedLines.size === 0 || !JS_EXT_RE.test(file) || isSubprocessLoopExcludedPath(file)) continue;
    if (allow.length > 0 && matchesAny(allow, file)) continue;
    const source = readFile(file) ?? readFile(`./${file}`);
    if (typeof source !== 'string') continue;
    filesScanned++;
    const res = scanSubprocessLoopsInFile({ file, source, addedLines: entry.addedLines });
    findings.push(...res.findings);
    waived.push(...res.waived);
    explain.push(...res.explain);
  }

  findings.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || (a.column ?? 0) - (b.column ?? 0));
  waived.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || (a.column ?? 0) - (b.column ?? 0));
  return { findings, waived, explain, filesScanned, elapsedMs: Number((performance.now() - t0).toFixed(3)) };
}

const toReplayFinding = (f: SubprocessLoopFinding): ReplayEvalFinding => ({
  path: f.path, line: f.line, symbol: f.symbol, loop_kind: f.loop_kind,
  subprocess_callee: f.subprocess_callee, batch_alternative: f.batch_alternative, chain: f.chain, severity: 'warn',
});

const isReplayEvalRequest = (input: ReplayEvalRequest | DiffGuardSubprocessInput): input is ReplayEvalRequest =>
  'unified_diff' in input && Array.isArray((input as ReplayEvalRequest).files);

/**
 * Canonical subprocess-loop-replay.v1 replay entrypoint.
 * Accepts either a ReplayEvalRequest ({ unified_diff, files, trailers? }) or a
 * DiffGuardInput subset ({ touched, diffs, afterFiles, config? }) and returns a
 * deterministic ReplayEvalResponse (llm_calls: 0, severity: 'warn', merge_veto: false).
 */
export function analyzeSubprocessLoops(input: ReplayEvalRequest | DiffGuardSubprocessInput): ReplayEvalResponse {
  const t0 = performance.now();
  const findings: SubprocessLoopFinding[] = [], waived: SubprocessLoopFinding[] = [];

  if (isReplayEvalRequest(input)) {
    const diffMap = parseDiffAddedLines(input.unified_diff ?? '');
    for (const f of input.files) {
      if (f.status === 'D') continue;
      const file = normPath(f.path);
      if (!JS_EXT_RE.test(file) || isSubprocessLoopExcludedPath(file)) continue;
      const entered = f.status === 'R' && !!f.renamed_from && isSubprocessLoopExcludedPath(f.renamed_from);
      const addedLines: ReadonlySet<number> | null = (f.status === 'A' || entered) ? null : (diffMap.get(file)?.addedLines ?? new Set<number>());
      if (addedLines && addedLines.size === 0) continue;
      const res = scanSubprocessLoopsInFile({ file, source: f.after_content, addedLines });
      findings.push(...res.findings);
      waived.push(...res.waived);
    }
  } else {
    const allow = input.config?.allow ?? [];
    for (const t of input.touched) {
      if (t.status === 'D') continue;
      const file = normPath(t.path), oldFile = t.renamedFrom ? normPath(t.renamedFrom) : '';
      if (!JS_EXT_RE.test(file) || isSubprocessLoopExcludedPath(file) || (allow.length > 0 && matchesAny(allow, file))) continue;
      const source = input.afterFiles.get(file);
      if (typeof source !== 'string') continue;
      const diff: ParsedFileDiff | undefined = input.diffs.get(file);
      const entered = t.status === 'R' && !!oldFile && ((allow.length > 0 && matchesAny(allow, oldFile)) || isSubprocessLoopExcludedPath(oldFile));
      const addedLines: ReadonlySet<number> | ReadonlyMap<number, string> | null = (t.status === 'A' || entered) ? null : (diff ? diff.addedLines : new Set<number>());
      if ((addedLines instanceof Set || addedLines instanceof Map) && addedLines.size === 0) continue;
      const res = scanSubprocessLoopsInFile({ file, source, addedLines });
      findings.push(...res.findings);
      waived.push(...res.waived);
    }
  }

  findings.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || (a.column ?? 0) - (b.column ?? 0));
  waived.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || (a.column ?? 0) - (b.column ?? 0));
  return {
    schema_version: REPLAY_SCHEMA_VERSION,
    triggered: findings.length > 0,
    severity: 'warn',
    merge_veto: false,
    llm_calls: 0,
    elapsed_ms: Number((performance.now() - t0).toFixed(3)),
    findings: findings.map(toReplayFinding),
    waived: waived.map(w => ({ ...toReplayFinding(w), reason: w.waived?.reason ?? '' })),
  };
}

/** Read-only CLI JSON mode (Mode B): reads one ReplayEvalRequest from stdin (or --input <file>) and prints ReplayEvalResponse. */
if (import.meta.main) {
  const args = process.argv.slice(2);
  const idx = args.indexOf('--input');
  const raw = idx >= 0 && args[idx + 1] ? fs.readFileSync(args[idx + 1]!, 'utf8') : fs.readFileSync(0, 'utf8');
  process.stdout.write(JSON.stringify(analyzeSubprocessLoops(JSON.parse(raw) as ReplayEvalRequest)) + '\n');
}
