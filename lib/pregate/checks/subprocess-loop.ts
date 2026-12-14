/**
 * Advisory Tier-1 detector for subprocess-per-item loops (O(N) process spawns).
 *
 * Uses lazy-loaded @babel/parser (zero static third-party imports, bounded linear
 * O(N) traversal, zero ReDoS, zero LLM calls) over changed TypeScript/JavaScript
 * and extensionless bun/node/deno shebang scripts to flag input-sized loops
 * invoking subprocess sinks directly, via proven same-file local wrappers
 * (1-2 hops, including promisify, curried factories, higher-order loop helpers),
 * or via injected git/gh CLI runners passing literal CLI subcommands.
 *
 * Strictly advisory: findings always carry severity 'warn' and merge_veto: false.
 * Concurrent per-item spawns (Promise.all(items.map(...)), worker pools, custom
 * concurrency helpers) still create O(N) subprocesses and are flagged; only true
 * batching (e.g. git cat-file --batch --buffer outside a loop or chunked batch
 * invocations) clears the warning.
 */
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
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

interface LineSpan { start: number; end: number }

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
  sinkSpans: LineSpan[];
  wrapperFns: AstNode[];
}

interface HigherOrderLoopMeta {
  kind: SubprocessLoopKind;
  concurrent: boolean;
}

interface LocalDef {
  kind: 'fn' | 'promisify' | 'factory-call' | 'alias' | 'small-array' | 'small-object' | 'small-number' | 'param' | 'class-or-obj' | 'other';
  name: string;
  node?: AstNode;
  aliasTarget?: AstNode;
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
  loopId: number;
  kind: SubprocessLoopKind;
  headerLine: number;
  headerSpan: LineSpan;
  inputSized: boolean;
  concurrent: boolean;
  strideLoop: boolean;
  isWorkerOuter: boolean;
  label?: string;
}

interface FileImports {
  cpNamespaces: Set<string>;
  subprocessImports: Map<string, { sink: string; isAsync: boolean }>;
  poolHelperImports: Map<string, { cbIndex: number; kind: SubprocessLoopKind }>;
  nonSubprocessImports: Set<string>;
  promisifyNames: Set<string>;
  utilNamespaces: Set<string>;
  hasChildProcessMention: boolean;
  hasAnyImport: boolean;
}

interface FindingRecord {
  finding: SubprocessLoopFinding;
  enclosingFn: AstNode | null;
  wrapperFns: readonly AstNode[];
  loopId: number;
}

interface WalkCtx {
  file: string;
  imports: FileImports;
  commentLines: ReadonlyMap<number, string[]>;
  addedSet: ReadonlySet<number> | null;
  wrapperMemo: Map<AstNode, Map<number, SinkProof | null>>;
  hoMemo: Map<AstNode, Map<number, Map<number, HigherOrderLoopMeta>>>;
  activeRecords: FindingRecord[];
  waived: SubprocessLoopFinding[];
  explain: string[];
  seenKeys: Set<string>;
  seenLoopIds: Set<number>;
  nextLoopId: number;
  steps: number;
}

type BabelParseFn = (code: string, opts: Record<string, unknown>) => { program: unknown; comments?: unknown[] };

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

const JS_EXT_RE = /\.[cm]?[jt]sx?$/i;
const TSX_EXT_RE = /\.tsx$/i;
const TS_ONLY_EXT_RE = /\.[cm]?ts$/i;
const JS_TS_SHEBANG_RE = /^#![^\n]*(?:\/env\s+(?:-S\s+)?|\/)\b(?:bun|node|tsx|ts-node|deno)\b/;
const NON_SCRIPT_BASENAMES = new Set(['Makefile', 'Dockerfile', 'LICENSE', 'README', 'CHANGELOG', 'VERSION', 'CODEOWNERS', 'Procfile', 'Gemfile', 'Rakefile', 'Brewfile', 'Justfile']);
const TEST_OR_FIXTURE_DIR_RE = /(?:^|\/)(?:test|tests|__tests__|fixtures|__fixtures__|testdata|golden|__snapshots__)\//;

// Strictly linear O(N) prefilters (no unbounded nested/overlapping scans).
const FAST_SINK_RE = /\b(?:spawnSync|execFileSync|execSync|execFile|execa|execaSync|execaCommand|child_process|childProcess|cross-spawn|tinyexec|nano-spawn|shelljs)\b|(?<!\.)\b(?:spawn|exec)\b|Bun\s*\.\s*(?:spawn|\$)|(?:from|require\s*\()\s*['"](?:bun|zx|zx\/core|execa|tinyexec|nano-spawn|shelljs)['"]|\b(?:Git|GitRunner|GitFn|RunGit|ExecGit|Gh|GhRunner|GhFn|RunGh|ExecGh)\b|(?:^|[^\w$])(?:git|gitRun|runGit|execGit|gitCmd|gitExec|gitSync|gitAsync|gitBuffer|gitBuf|gh|ghRun|runGh|execGh|ghCmd|ghExec)\s*[<(]/;
const FAST_LOOP_RE = /\b(?:for|while|do)\b|(?:\?\.|\.)\s*(?:map|forEach|flatMap|reduce|reduceRight|filter|some|every|find)\s*[<(]|\bArray\s*\.\s*from\s*\(|\b(?:pMap|asyncPool|mapLimit|runPool)\b/;

const SMALL_FIXED_MAX = 8;
const MAX_WRAPPER_HOPS = 2;
const MAX_AST_DEPTH = 256;
const MAX_WALK_STEPS = 250_000;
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
const TINYEXEC_METHODS = new Set(['x', 'exec']);
const TAGGED_DOLLAR_SINKS = new Set(['Bun.$', 'execa.$', 'zx.$']);

const ITER_METHODS = new Map<string, SubprocessLoopKind>([
  ['map', 'array-map'], ['forEach', 'array-forEach'], ['flatMap', 'array-flatMap'],
  ['reduce', 'array-reduce'], ['reduceRight', 'array-reduce'],
  ['filter', 'array-filter'], ['some', 'array-filter'], ['every', 'array-filter'], ['find', 'array-filter'],
]);

const PROMISE_AGG_METHODS = new Set(['all', 'allSettled', 'race', 'any']);
const EVENT_LISTENER_METHODS = new Set(['addEventListener', 'removeEventListener', 'on', 'once', 'off']);
const IMPERATIVE_LOOPS = new Set<SubprocessLoopKind>(['for', 'for-of', 'for-in', 'while', 'do-while', 'worker-pool']);

const GIT_RUNNER_NAME_RE = /^(?:git|gitRun|runGit|execGit|gitCmd|gitExec|gitSync|gitAsync|gitBuffer|gitBuf)$/i;
const GH_RUNNER_NAME_RE = /^(?:gh|ghRun|runGh|execGh|ghCmd|ghExec)$/i;
const GIT_TYPE_RE = /^(?:Git|GitRunner|GitFn|RunGit|ExecGit)$/;
const GH_TYPE_RE = /^(?:Gh|GhRunner|GhFn|RunGh|ExecGh)$/;
const RETRY_PARAM_RE = /^(?:max)?(?:retries|attempts|tries)$/i;
const RETRY_COUNTER_NAME_RE = /^(?:attempt|attempts|try|tries|tryCount|retry|retries|retryCount|n|i|k|count|step|pass|round|iter|iteration)$/i;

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

/** Sanitize and bound AST-derived display strings to block newline injection and output amplification. */
function sanitizeDisplay(raw: string, maxLen: number): string {
  const clean = raw.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return maxLen > 3 ? `${clean.slice(0, maxLen - 3)}...` : clean.slice(0, maxLen);
}

/** Reject absolute paths, Windows drive prefixes, NUL bytes, and dot/parent traversal segments. */
export function isSafeRepoRelativePath(rawPath: string): boolean {
  if (!rawPath || rawPath.includes('\0')) return false;
  const p = rawPath.replace(/\\/g, '/');
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) return false;
  const stripped = p.startsWith('./') ? p.slice(2) : p;
  if (!stripped) return false;
  for (const seg of stripped.split('/')) {
    if (!seg || seg === '.' || seg === '..') return false;
  }
  return true;
}

/** Whether a path without a file extension could be an executable JS/TS shebang CLI script (e.g. bin/*). */
export function isExtensionlessScriptCandidate(filePath: string): boolean {
  const p = normPath(filePath);
  const base = path.posix.basename(p);
  return !!base && !base.includes('.') && !NON_SCRIPT_BASENAMES.has(base);
}

/** Whether source begins with a bun/node/tsx/ts-node/deno shebang line. */
export function hasJsTsShebang(source: string): boolean {
  return JS_TS_SHEBANG_RE.test(source.slice(0, 256));
}

/** Whether a file should be scanned as JS/TS (either by extension or by bun/node/deno shebang on an extensionless script). */
export function isSubprocessLoopScannableFile(filePath: string, source: string): boolean {
  return JS_EXT_RE.test(filePath) || (isExtensionlessScriptCandidate(filePath) && hasJsTsShebang(source));
}

/** Whether a file path is a test file or fixture directory excluded from subprocess-loop warnings. */
export function isSubprocessLoopExcludedPath(filePath: string): boolean {
  const p = normPath(filePath);
  return TEST_OR_FIXTURE_DIR_RE.test(p) || isTestFile(p);
}

function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"')) return raw.replace(/\t.*$/, '');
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
  let oldPath = '', newPath = '', newLine = 0, oldRem = 0, newRem = 0, inHunk = false;
  let cur: { path: string; oldPath?: string; binary?: boolean; addedLines: Set<number> } | null = null;
  const ensure = () => {
    const key = newPath || oldPath;
    if (!key) return null;
    const entry = out.get(key) ?? { path: key, ...(oldPath && oldPath !== key ? { oldPath } : {}), addedLines: new Set<number>() };
    if (oldPath && oldPath !== key && !entry.oldPath) entry.oldPath = oldPath;
    out.set(key, entry);
    return entry;
  };
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith('diff --git ')) { oldPath = ''; newPath = ''; cur = null; inHunk = false; oldRem = 0; newRem = 0; continue; }
    if (!inHunk && line.startsWith('rename from ')) { oldPath = normPath(unquoteGitPath(line.slice(12))); continue; }
    if (!inHunk && line.startsWith('rename to ')) { newPath = normPath(unquoteGitPath(line.slice(10))); cur = ensure(); continue; }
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
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      oldRem = hunk[2] !== undefined ? Number(hunk[2]) : 1;
      newLine = Number(hunk[3]);
      newRem = hunk[4] !== undefined ? Number(hunk[4]) : 1;
      inHunk = oldRem > 0 || newRem > 0;
      cur = cur ?? ensure();
      continue;
    }
    if (!inHunk || !cur) continue;
    if (line.startsWith('+')) { cur.addedLines.add(newLine++); if (newRem > 0) newRem--; }
    else if (line.startsWith('-')) { if (oldRem > 0) oldRem--; }
    else if (line.startsWith(' ') || line === '') { newLine++; if (oldRem > 0) oldRem--; if (newRem > 0) newRem--; }
    else if (!line.startsWith('\\ ')) { inHunk = false; continue; }
    if (oldRem <= 0 && newRem <= 0) inHunk = false;
  }
  return out;
}

function parseJsTs(filePath: string, source: string): { program: AstNode; comments: CommentToken[] } | null {
  const parseFn = loadBabelParser();
  if (!parseFn) return null;
  const isShebang = !JS_EXT_RE.test(filePath);
  const pluginSets: string[][] = TSX_EXT_RE.test(filePath)
    ? [['typescript', 'jsx', 'decorators-legacy'], ['typescript', 'jsx', 'decorators', 'decoratorAutoAccessors']]
    : (TS_ONLY_EXT_RE.test(filePath) || isShebang)
      ? [['typescript', 'decorators-legacy'], ['typescript', 'decorators', 'decoratorAutoAccessors'], ['typescript', 'jsx', 'decorators-legacy']]
      : [['jsx', 'decorators-legacy'], ['jsx', 'decorators', 'decoratorAutoAccessors']];
  for (const plugins of pluginSets) {
    try {
      const ast = parseFn(source, {
        sourceType: 'unambiguous',
        allowAwaitOutsideFunction: true,
        allowReturnOutsideFunction: true,
        allowUndeclaredExports: true,
        attachComment: false,
        errorRecovery: false,
        plugins,
      });
      return { program: ast.program as AstNode, comments: (ast.comments ?? []) as CommentToken[] };
    } catch { /* retry next plugin set */ }
  }
  return null;
}

function unwrap(node: unknown): AstNode | null {
  let cur = node && typeof node === 'object' ? (node as AstNode) : null;
  let steps = 0;
  while (cur && UNWRAP_TYPES.has(cur.type) && steps++ < 32) {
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
  if (n.type === 'Identifier' && typeof n.name === 'string') return sanitizeDisplay(n.name, 80);
  if (n.type === 'StringLiteral' && typeof n.value === 'string') return sanitizeDisplay(n.value, 80);
  if (n.type === 'PrivateName') return idName(n.id) ? `#${sanitizeDisplay(idName(n.id)!, 79)}` : null;
  return null;
}

function stringLiteralValue(node: unknown): string | null {
  const n = unwrap(node);
  if (!n) return null;
  if (n.type === 'StringLiteral' && typeof n.value === 'string') return n.value;
  if (n.type === 'TemplateLiteral' && Array.isArray(n.expressions) && n.expressions.length === 0 && Array.isArray(n.quasis) && n.quasis.length === 1) {
    const q = n.quasis[0] as { value?: { cooked?: string | null; raw?: string } };
    return q.value?.cooked ?? q.value?.raw ?? null;
  }
  return null;
}

function templateHeadTokens(node: unknown): string[] {
  const n = unwrap(node);
  if (!n) return [];
  if (n.type === 'StringLiteral' && typeof n.value === 'string') return n.value.trim().split(/\s+/).filter(Boolean).slice(0, 6);
  if (n.type === 'TemplateLiteral' && Array.isArray(n.quasis) && n.quasis.length > 0) {
    const q0 = (n.quasis[0] as { value?: { cooked?: string | null; raw?: string } }).value;
    return (q0?.cooked ?? q0?.raw ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 6);
  }
  return [];
}

function nodeSpan(node: AstNode | null | undefined): LineSpan {
  const s = node?.loc?.start.line ?? 1;
  const e = node?.loc?.end.line ?? s;
  return { start: s, end: Math.max(s, e) };
}

function loopHeaderSpan(loopNode: AstNode): LineSpan {
  const start = loopNode.loc?.start.line ?? 1;
  const body = loopNode.body as AstNode | undefined;
  const bodyStart = body?.loc?.start.line;
  const end = bodyStart && bodyStart >= start ? bodyStart : start;
  return { start, end };
}

function lookupDef(scope: Scope | null, name: string): LocalDef | null {
  for (let cur = scope; cur; cur = cur.parent) {
    const found = cur.defs.get(name);
    if (found) return found;
  }
  return null;
}

function isPromiseAggVar(scope: Scope | null, name: string): boolean {
  for (let cur = scope; cur; cur = cur.parent) {
    if (cur.promiseAggVars?.has(name)) return true;
  }
  return false;
}

function numericLiteralValue(node: unknown, scope: Scope, depth = 0): number | null {
  if (depth > 8) return null;
  const n = unwrap(node);
  if (!n) return null;
  if (n.type === 'NumericLiteral' && typeof n.value === 'number') return n.value;
  if (n.type === 'UnaryExpression' && n.operator === '-' && typeof (unwrap(n.argument)?.value) === 'number') {
    return -(unwrap(n.argument)!.value as number);
  }
  if (n.type === 'Identifier' && typeof n.name === 'string') {
    const def = lookupDef(scope, n.name);
    return def?.kind === 'small-number' && typeof def.numValue === 'number' ? def.numValue : null;
  }
  if (n.type === 'ConditionalExpression') {
    const c = numericLiteralValue(n.consequent, scope, depth + 1);
    const a = numericLiteralValue(n.alternate, scope, depth + 1);
    if (c !== null && a !== null) return Math.max(c, a);
  }
  if (n.type === 'CallExpression') {
    const c = unwrap(n.callee);
    if (c?.type === 'MemberExpression' && idName(c.object) === 'Math' && propKeyName(c.property, Boolean(c.computed)) === 'min') {
      const vals = (Array.isArray(n.arguments) ? (n.arguments as AstNode[]) : [])
        .map(a => numericLiteralValue(a, scope, depth + 1))
        .filter((v): v is number => v !== null && v >= 0);
      if (vals.length > 0) return Math.min(...vals);
    }
  }
  if (n.type === 'MemberExpression' && !n.computed && propKeyName(n.property, false) === 'length') {
    const obj = unwrap(n.object);
    if (obj?.type === 'ArrayExpression' && Array.isArray(obj.elements)) return obj.elements.length;
  }
  return null;
}

function typeAnnotationName(idNode: AstNode | null | undefined): string | null {
  const ta = (idNode?.typeAnnotation as AstNode | undefined)?.typeAnnotation as AstNode | undefined;
  if (!ta || ta.type !== 'TSTypeReference') return null;
  const tn = ta.typeName as AstNode | undefined;
  if (tn?.type === 'Identifier' && typeof tn.name === 'string') return tn.name;
  return tn?.type === 'TSQualifiedName' ? idName(tn.right) : null;
}

const isSpawnSyncLocalModule = (spec: string): boolean => /(?:^|\/)(?:spawn|spawn[-_]sync|child[-_]process)(?:\.[cm]?[jt]s)?$/i.test(spec);

function isRequireCall(init: AstNode | null): string | null {
  if (!init || init.type !== 'CallExpression' || idName(init.callee) !== 'require') return null;
  return stringLiteralValue(Array.isArray(init.arguments) ? init.arguments[0] : null);
}

function analyzeImports(program: AstNode): FileImports {
  const res: FileImports = {
    cpNamespaces: new Set(), subprocessImports: new Map(), poolHelperImports: new Map(),
    nonSubprocessImports: new Set(), promisifyNames: new Set(), utilNamespaces: new Set(),
    hasChildProcessMention: false, hasAnyImport: false,
  };
  const registerNamed = (src: string, imported: string, local: string) => {
    const isCp = src === 'node:child_process' || src === 'child_process';
    const isLocalSpawn = isSpawnSyncLocalModule(src);
    if ((isCp || isLocalSpawn) && CP_METHODS.has(imported)) {
      res.subprocessImports.set(local, { sink: imported, isAsync: DIRECT_ASYNC_SINKS.has(imported) });
    } else if (src === 'cross-spawn' && (imported === 'sync' || imported === 'spawn')) {
      res.subprocessImports.set(local, { sink: `cross-spawn.${imported}`, isAsync: imported !== 'sync' });
    } else if (src === 'execa' && (EXECA_SYNC.has(imported) || EXECA_ASYNC.has(imported))) {
      res.subprocessImports.set(local, { sink: imported === '$' ? 'execa.$' : imported, isAsync: EXECA_ASYNC.has(imported) });
    } else if (src === 'tinyexec' && TINYEXEC_METHODS.has(imported)) {
      res.subprocessImports.set(local, { sink: `tinyexec.${imported}`, isAsync: true });
    } else if ((src === 'zx' || src === 'zx/core') && imported === '$') {
      res.subprocessImports.set(local, { sink: 'zx.$', isAsync: true });
    } else if (src === 'shelljs' && imported === 'exec') {
      res.subprocessImports.set(local, { sink: 'shelljs.exec', isAsync: false });
    } else if (src === 'bun' && imported === '$') {
      res.subprocessImports.set(local, { sink: 'Bun.$', isAsync: true });
    } else if ((src === 'node:util' || src === 'util') && imported === 'promisify') {
      res.promisifyNames.add(local);
    } else if (src === 'p-map' && imported === 'pMap') {
      res.poolHelperImports.set(local, { cbIndex: 1, kind: 'worker-pool' });
    } else {
      res.nonSubprocessImports.add(local);
    }
  };
  const registerDefault = (src: string, local: string) => {
    if (src === 'node:child_process' || src === 'child_process') res.cpNamespaces.add(local);
    else if (src === 'cross-spawn') res.subprocessImports.set(local, { sink: 'cross-spawn', isAsync: true });
    else if (src === 'execa') res.subprocessImports.set(local, { sink: 'execa', isAsync: true });
    else if (src === 'tinyexec') res.subprocessImports.set(local, { sink: 'tinyexec.x', isAsync: true });
    else if (src === 'nano-spawn') res.subprocessImports.set(local, { sink: 'nano-spawn', isAsync: true });
    else if (src === 'shelljs') res.cpNamespaces.add(local);
    else if (src === 'p-map') res.poolHelperImports.set(local, { cbIndex: 1, kind: 'worker-pool' });
    else if (src === 'tiny-async-pool' || src === 'async-pool') res.poolHelperImports.set(local, { cbIndex: 2, kind: 'worker-pool' });
    else if (src === 'node:util' || src === 'util') res.utilNamespaces.add(local);
    else res.nonSubprocessImports.add(local);
  };
  const isSpawnPkg = (src: string) =>
    src === 'node:child_process' || src === 'child_process' || src === 'cross-spawn' || src === 'execa'
    || src === 'tinyexec' || src === 'zx' || src === 'zx/core' || src === 'nano-spawn' || src === 'shelljs'
    || isSpawnSyncLocalModule(src);

  for (const stmt of Array.isArray(program.body) ? (program.body as AstNode[]) : []) {
    if (stmt.type === 'ImportDeclaration') {
      res.hasAnyImport = true;
      const src = stringLiteralValue(stmt.source);
      if (!src) continue;
      if (isSpawnPkg(src)) res.hasChildProcessMention = true;
      if (stmt.importKind === 'type') continue;
      for (const sp of Array.isArray(stmt.specifiers) ? (stmt.specifiers as AstNode[]) : []) {
        const local = idName(sp.local);
        if (!local || sp.importKind === 'type') continue;
        if (sp.type === 'ImportNamespaceSpecifier') {
          if (src === 'node:child_process' || src === 'child_process' || src === 'shelljs') res.cpNamespaces.add(local);
          else if (src === 'node:util' || src === 'util') res.utilNamespaces.add(local);
        } else if (sp.type === 'ImportDefaultSpecifier') {
          registerDefault(src, local);
        } else if (sp.type === 'ImportSpecifier') {
          registerNamed(src, idName(sp.imported) ?? stringLiteralValue(sp.imported) ?? local, local);
        }
      }
    } else if (stmt.type === 'VariableDeclaration') {
      for (const d of Array.isArray(stmt.declarations) ? (stmt.declarations as AstNode[]) : []) {
        const src = isRequireCall(unwrap(d.init));
        if (!src) continue;
        res.hasAnyImport = true;
        if (isSpawnPkg(src)) res.hasChildProcessMention = true;
        const target = d.id as AstNode | undefined;
        if (target?.type === 'Identifier' && typeof target.name === 'string') registerDefault(src, target.name);
        else if (target?.type === 'ObjectPattern' && Array.isArray(target.properties)) {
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
  if (n.type === 'ObjectExpression' && Array.isArray(n.properties)) {
    return n.properties.length <= SMALL_FIXED_MAX && (n.properties as AstNode[]).every(p => p.type !== 'SpreadElement');
  }
  const name = idName(n);
  return !!name && lookupDef(scope, name)?.kind === 'small-object';
}

function isSmallLiteralArrayExpr(node: unknown, scope: Scope, depth = 0): boolean {
  if (depth > 32) return false;
  const n = unwrap(node);
  if (!n) return false;
  if (n.type === 'ArrayExpression' && Array.isArray(n.elements)) {
    return n.elements.length <= SMALL_FIXED_MAX && (n.elements as AstNode[]).every(e => e && e.type !== 'SpreadElement');
  }
  if (n.type === 'NewExpression' && idName(n.callee) === 'Set') {
    const a0 = Array.isArray(n.arguments) ? n.arguments[0] : null;
    return isSmallLiteralArrayExpr(a0, scope, depth + 1);
  }
  if (n.type === 'CallExpression') {
    const c = unwrap(n.callee);
    const args = Array.isArray(n.arguments) ? (n.arguments as AstNode[]) : [];
    if (c?.type === 'MemberExpression' && idName(c.object) === 'Object'
      && /^(?:keys|values|entries)$/.test(propKeyName(c.property, Boolean(c.computed)) ?? '') && args.length >= 1) {
      return isSmallLiteralObjectExpr(args[0], scope);
    }
    if (c?.type === 'MemberExpression' && propKeyName(c.property, Boolean(c.computed)) === 'slice' && args.length >= 1) {
      const a0 = numericLiteralValue(args[0], scope);
      const a1 = args[1] !== undefined ? numericLiteralValue(args[1], scope) : null;
      if (a0 !== null && a1 !== null && a1 >= a0 && a1 - a0 <= SMALL_FIXED_MAX) return true;
      if (a0 !== null && a1 === null && a0 < 0 && -a0 <= SMALL_FIXED_MAX) return true;
    }
  }
  const name = idName(n);
  return !!name && lookupDef(scope, name)?.kind === 'small-array';
}

function extractReturnedFunction(fnNode: AstNode): AstNode | undefined {
  const body = fnNode.body as AstNode | undefined;
  if (!body) return undefined;
  if (body.type === 'ArrowFunctionExpression' || body.type === 'FunctionExpression') return body;
  if (body.type === 'BlockStatement' && Array.isArray(body.body)) {
    for (const st of body.body as AstNode[]) {
      if (st.type === 'ReturnStatement') {
        const arg = unwrap(st.argument);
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

function unwrapCallableInit(node: AstNode | null, depth = 0): AstNode | null {
  if (depth > 64) return null;
  const cur = unwrap(node);
  if (!cur) return null;
  if (cur.type === 'ArrowFunctionExpression' || cur.type === 'FunctionExpression') return cur;
  if (cur.type === 'LogicalExpression' && (cur.operator === '??' || cur.operator === '||')) {
    return unwrapCallableInit(cur.right as AstNode | null, depth + 1) ?? unwrapCallableInit(cur.left as AstNode | null, depth + 1);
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
          const id = idName(a);
          if (id) vars.add(id);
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

function collectScopeDefs(stmts: AstNode[], scope: Scope, imports: FileImports, scanPromiseAgg = false): void {
  if (scanPromiseAgg) {
    const pVars = collectPromiseAggVars(stmts);
    if (pVars.size > 0) scope.promiseAggVars = pVars;
  }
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
      const init = unwrap(d.init);
      if (isRequireCall(init)) continue;
      if (d.id && (d.id as AstNode).type === 'ObjectPattern' && init) {
        for (const p of Array.isArray((d.id as AstNode).properties) ? ((d.id as AstNode).properties as AstNode[]) : []) {
          if (p.type !== 'ObjectProperty') continue;
          const prop = propKeyName(p.key, Boolean(p.computed)), loc = idName(p.value);
          if (prop && loc) {
            scope.defs.set(loc, { kind: 'alias', name: loc, aliasTarget: { type: 'MemberExpression', object: init, property: { type: 'Identifier', name: prop }, computed: false }, node: init, scope });
          }
        }
        continue;
      }
      const name = idName(d.id);
      if (!name) continue;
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
      if (init.type === 'Identifier' || init.type === 'MemberExpression' || init.type === 'OptionalMemberExpression') {
        scope.defs.set(name, { kind: 'alias', name, aliasTarget: init, node: init, scope }); continue;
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
        const valNode = prop.value as AstNode | undefined;
        const dVal = valNode?.type === 'AssignmentPattern' ? numericLiteralValue(valNode.right, scope) : null;
        const target = valNode?.type === 'AssignmentPattern' ? (valNode.left as AstNode) : valNode;
        const n = idName(target);
        if (!n) continue;
        if (dVal !== null && dVal >= 0 && dVal <= SMALL_FIXED_MAX && RETRY_PARAM_RE.test(n)) {
          scope.defs.set(n, { kind: 'small-number', name: n, numValue: dVal, scope });
        } else {
          scope.defs.set(n, { kind: 'param', name: n, scope });
        }
      }
    }
  }
}

function createFunctionScope(fnNode: AstNode, parent: Scope, imports: FileImports, scanPromiseAgg = true): Scope {
  const scope: Scope = { parent, defs: new Map(), ownerClass: parent.ownerClass };
  collectParamDefs(fnNode.params, scope);
  const body = fnNode.body as AstNode | undefined;
  if (body?.type === 'BlockStatement' && Array.isArray(body.body)) collectScopeDefs(body.body as AstNode[], scope, imports, scanPromiseAgg);
  return scope;
}

function extractArrayStrings(arrNode: AstNode): { literals: string[]; hasSpread: boolean; spreadVarNames: string[] } {
  const literals: string[] = [], spreadVarNames: string[] = [];
  let hasSpread = false;
  for (const el of Array.isArray(arrNode.elements) ? (arrNode.elements as AstNode[]) : []) {
    if (!el) continue;
    if (el.type === 'SpreadElement') {
      hasSpread = true;
      const arg = unwrap(el.argument);
      const name = idName(arg);
      if (name) spreadVarNames.push(name);
      else if (arg?.type === 'CallExpression' && arg.callee && (arg.callee as AstNode).type === 'MemberExpression') {
        const prop = propKeyName((arg.callee as AstNode).property, Boolean((arg.callee as AstNode).computed));
        if (prop === 'slice' || prop === 'map') spreadVarNames.push(prop);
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

function formatArgsPreview(args: readonly string[]): string {
  if (!args.length) return '...';
  const shown = args.slice(0, 2).map(a => `'${sanitizeDisplay(a, 32)}'`).join(', ');
  return sanitizeDisplay(`[${shown}, ...]`, 96);
}

function extractCommandFromCall(call: AstNode, sinkName: string, isAsyncSink: boolean): CommandEvidence {
  if (call.type === 'TaggedTemplateExpression') {
    const toks = templateHeadTokens(call.quasi);
    const bin = toks[0] ? sanitizeDisplay(toks[0], 40) : undefined;
    const cmdArgs = toks.slice(1).map(a => sanitizeDisplay(a, 40));
    const joined = sanitizeDisplay(toks.join(' '), 64);
    return {
      bin, args: cmdArgs,
      rawCallee: `${sinkName}(${bin ? JSON.stringify(joined) : '...'})`,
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
  } else if (/(?:^|\.)exec(?:Sync)?$|^execaCommand(?:Sync)?$|^shelljs\.exec$/.test(sinkName)) {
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

  const safeBin = bin ? sanitizeDisplay(bin, 40) : undefined;
  const safeArgs = cmdArgs.map(a => sanitizeDisplay(a, 40));
  const argPreview = safeArgs.length
    ? sanitizeDisplay(`, [${safeArgs.slice(0, 2).map(a => `'${a}'`).join(', ')}${safeArgs.length > 2 ? ', ...' : ''}]`, 96)
    : '';
  return {
    bin: safeBin, args: safeArgs,
    rawCallee: safeBin ? `${sinkName}('${safeBin}'${argPreview})` : `${sinkName}(...)`,
    isBatch: argsHaveBatchFlag(safeBin, safeArgs), hasChunkSpreadOrJoin, isAsyncSink,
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
      args = ext.literals.map(a => sanitizeDisplay(a, 40));
      if (ext.hasSpread && ext.spreadVarNames.some(v => v === 'slice' || /chunk|batch|group|files|paths|oids|blobs/i.test(v))) hasSpread = true;
    } else if (i === 0 && (u.type === 'StringLiteral' || u.type === 'TemplateLiteral')) {
      const toks = templateHeadTokens(u).map(t => sanitizeDisplay(t, 40));
      if (toks.length) stringArgs.push(...toks);
      if (toks.length === 1 && !toks[0]!.startsWith('-')) bin = toks[0];
      else if (toks.length >= 2) { bin = toks[0]; if (!args.length) args = toks.slice(1); }
      else if (toks[0]?.startsWith('--batch') && !args.length) args = [toks[0]];
    } else if (u.type === 'StringLiteral' && typeof u.value === 'string') {
      const sv = sanitizeDisplay(u.value, 40);
      stringArgs.push(sv);
      if (sv.startsWith('--batch') && !args.length) args = [sv];
    } else if (u.type === 'ObjectExpression' && hasStdinBatchJoin(u)) {
      hasJoin = true;
    } else if (exprContainsJoinOrSlice(u)) {
      hasJoin = true;
    }
  }
  const previewList = args.length ? args : stringArgs;
  return { bin, args, stringArgs, hasSpread, hasJoin, argPreview: formatArgsPreview(previewList) };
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
  const span = nodeSpan(call);
  if (call.type === 'TaggedTemplateExpression') {
    const tag = unwrap(call.tag);
    const tName = idName(tag);
    if (tName && TAGGED_DOLLAR_SINKS.has(imports.subprocessImports.get(tName)?.sink ?? '')) {
      const sink = imports.subprocessImports.get(tName)!.sink;
      const cmd = extractCommandFromCall(call, sink, true);
      return { sinkName: sink, steps: [cmd.rawCallee], cmd, sinkSpans: [span], wrapperFns: [] };
    }
    if (tag?.type === 'MemberExpression' && idName(tag.object) === 'Bun' && propKeyName(tag.property, Boolean(tag.computed)) === '$') {
      const cmd = extractCommandFromCall(call, 'Bun.$', true);
      return { sinkName: 'Bun.$', steps: [cmd.rawCallee], cmd, sinkSpans: [span], wrapperFns: [] };
    }
    if (tag?.type === 'CallExpression') {
      const innerName = idName(tag.callee);
      const sink = innerName ? imports.subprocessImports.get(innerName)?.sink : undefined;
      if (sink && TAGGED_DOLLAR_SINKS.has(sink)) {
        const cmd = extractCommandFromCall(call, sink, true);
        return { sinkName: sink, steps: [cmd.rawCallee], cmd, sinkSpans: [span], wrapperFns: [] };
      }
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
      return { sinkName: `Bun.${prop}`, steps: [cmd.rawCallee], cmd, sinkSpans: [span], wrapperFns: [] };
    }
    if (objName && (imports.cpNamespaces.has(objName) || objName === 'child_process' || objName === 'childProcess') && CP_METHODS.has(prop)) {
      const cmd = extractCommandFromCall(call, `${objName}.${prop}`, DIRECT_ASYNC_SINKS.has(prop));
      return { sinkName: `${objName}.${prop}`, steps: [cmd.rawCallee], cmd, sinkSpans: [span], wrapperFns: [] };
    }
    if (objName && imports.subprocessImports.get(objName)?.sink === 'cross-spawn' && prop === 'sync') {
      const cmd = extractCommandFromCall(call, `${objName}.sync`, false);
      return { sinkName: `${objName}.sync`, steps: [cmd.rawCallee], cmd, sinkSpans: [span], wrapperFns: [] };
    }
    if (prop === 'spawnSync' || prop === 'execFileSync' || prop === 'execSync' || prop === 'execFile') {
      if (objName && lookupDef(scope, objName)?.kind === 'class-or-obj') return null;
      const sinkName = objName ? `${objName}.${prop}` : prop;
      const cmd = extractCommandFromCall(call, sinkName, prop === 'execFile');
      return { sinkName, steps: [cmd.rawCallee], cmd, sinkSpans: [span], wrapperFns: [] };
    }
    return null;
  }
  const name = idName(callee);
  if (!name || lookupDef(scope, name)) return null;
  const imp = imports.subprocessImports.get(name);
  if (imp) { const cmd = extractCommandFromCall(call, imp.sink, imp.isAsync); return { sinkName: imp.sink, steps: [cmd.rawCallee], cmd, sinkSpans: [span], wrapperFns: [] }; }
  if (DIRECT_SYNC_SINKS.has(name) || name === 'execFile') {
    const cmd = extractCommandFromCall(call, name, name === 'execFile');
    return { sinkName: name, steps: [cmd.rawCallee], cmd, sinkSpans: [span], wrapperFns: [] };
  }
  if ((name === 'spawn' || name === 'exec') && !imports.nonSubprocessImports.has(name) && (imports.hasChildProcessMention || !imports.hasAnyImport)) {
    const cmd = extractCommandFromCall(call, name, true);
    return { sinkName: name, steps: [cmd.rawCallee], cmd, sinkSpans: [span], wrapperFns: [] };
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
  const cliArgs = caller.stringArgs.length && !caller.args.length
    ? caller.stringArgs
    : (caller.bin && ((isGitRunner && GIT_SUBCOMMANDS.has(caller.bin)) || (isGhRunner && GH_SUBCOMMANDS.has(caller.bin)))
      ? [caller.bin, ...caller.args]
      : (caller.args.length ? caller.args : caller.stringArgs));
  if (!cliArgs.length) return null;
  const bin = isGitRunner ? 'git' : 'gh';
  const sub = isGitRunner ? findGitSubcommand(cliArgs) : cliArgs.find(a => !a.startsWith('-')) ?? null;
  if (!sub || (isGitRunner && !GIT_SUBCOMMANDS.has(sub)) || (isGhRunner && !GH_SUBCOMMANDS.has(sub))) return null;

  const label = sanitizeDisplay(`${displayCallee}(${formatArgsPreview(cliArgs)})`, 120);
  const cmd: CommandEvidence = {
    bin, args: cliArgs, rawCallee: label,
    isBatch: argsHaveBatchFlag(bin, cliArgs),
    hasChunkSpreadOrJoin: caller.hasSpread || caller.hasJoin,
    isAsyncSink: /async/i.test(runnerName),
  };
  return { sinkName: label, steps: [label], cmd, sinkSpans: [nodeSpan(call)], wrapperFns: [] };
}

function isSuppressedLoopNode(n: AstNode, scope: Scope, parentStmts: AstNode[] | null): boolean {
  if (n.type === 'ForOfStatement') return isSmallLiteralArrayExpr(n.right, scope);
  if (n.type === 'ForInStatement') return isSmallLiteralObjectExpr(n.right, scope);
  if (n.type === 'ForStatement') {
    const cls = classifyForStatement(n, scope);
    if (!cls.inputSized) return true;
    return !isCollectionIterCond(unwrap(n.test)) && hasSmallRetryLoopGuard(n.body as AstNode | null, scope, n.init as AstNode | null, null, n);
  }
  if (n.type === 'WhileStatement' || n.type === 'DoWhileStatement') {
    const test = unwrap(n.test);
    return isSmallWhileCounter(test, scope, parentStmts, n)
      || (!isCollectionIterCond(test) && hasSmallRetryLoopGuard(n.body as AstNode | null, scope, null, parentStmts, n));
  }
  return false;
}

function getWrapperMemo(ctx: WalkCtx, fnNode: AstNode, depth: number): { hit: boolean; value: SinkProof | null } {
  const byDepth = ctx.wrapperMemo.get(fnNode);
  if (byDepth && byDepth.has(depth)) return { hit: true, value: byDepth.get(depth) ?? null };
  return { hit: false, value: null };
}

function setWrapperMemo(ctx: WalkCtx, fnNode: AstNode, depth: number, value: SinkProof | null): void {
  let byDepth = ctx.wrapperMemo.get(fnNode);
  if (!byDepth) { byDepth = new Map(); ctx.wrapperMemo.set(fnNode, byDepth); }
  byDepth.set(depth, value);
}

function resolveFunctionWrapper(
  ctx: WalkCtx, fnNode: AstNode, parentScope: Scope, ownerClass: string | undefined,
  visiting: Set<AstNode>, depth: number,
): SinkProof | null {
  if (depth > MAX_WRAPPER_HOPS) return null;
  const cached = getWrapperMemo(ctx, fnNode, depth);
  if (cached.hit) return cached.value;
  if (visiting.has(fnNode) || ctx.steps >= MAX_WALK_STEPS) return null;

  visiting.add(fnNode);
  const fnScope = createFunctionScope(fnNode, parentScope, ctx.imports, false);
  if (ownerClass) fnScope.ownerClass = ownerClass;
  let found: SinkProof | null = null;

  const walk = (node: unknown, scope: Scope, astDepth: number, stmts: AstNode[] | null): void => {
    if (found || !node || typeof node !== 'object' || astDepth > MAX_AST_DEPTH || ++ctx.steps > MAX_WALK_STEPS) return;
    if (Array.isArray(node)) { for (const x of node) { walk(x, scope, astDepth + 1, stmts); if (found) return; } return; }
    const n = node as AstNode;
    if (n.type === 'FunctionDeclaration' || n.type === 'ClassDeclaration' || n.type === 'ClassExpression'
      || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression' || n.type === 'ObjectMethod') return;
    if (n.type === 'VariableDeclarator' && unwrapCallableInit(n.init as AstNode | null)) return;
    if (n.type === 'ForOfStatement' || n.type === 'ForInStatement' || n.type === 'ForStatement'
      || n.type === 'WhileStatement' || n.type === 'DoWhileStatement') {
      if (isSuppressedLoopNode(n, scope, stmts)) return;
    }
    if (n.type === 'BlockStatement' && n !== fnNode.body) {
      const child: Scope = { parent: scope, defs: new Map(), ownerClass: scope.ownerClass };
      const bodyStmts = Array.isArray(n.body) ? (n.body as AstNode[]) : [];
      collectScopeDefs(bodyStmts, child, ctx.imports);
      for (const st of bodyStmts) { walk(st, child, astDepth + 1, bodyStmts); if (found) return; }
      return;
    }
    if (n.type === 'NewExpression' && idName(n.callee) === 'Promise') {
      for (const a of Array.isArray(n.arguments) ? (n.arguments as AstNode[]) : []) {
        const u = unwrap(a);
        if (u && (u.type === 'ArrowFunctionExpression' || u.type === 'FunctionExpression')) {
          walk(u.body, createFunctionScope(u, scope, ctx.imports), astDepth + 1, null);
          if (found) return;
        }
      }
      return;
    }
    if (n.type === 'CallExpression' || n.type === 'OptionalCallExpression' || n.type === 'TaggedTemplateExpression') {
      const c = unwrap(n.callee);
      if (c?.type === 'MemberExpression' && EVENT_LISTENER_METHODS.has(propKeyName(c.property, Boolean(c.computed)) ?? '')) return;
      if (c?.type === 'MemberExpression' && ITER_METHODS.has(propKeyName(c.property, Boolean(c.computed)) ?? '')
        && isSmallLiteralArrayExpr(c.object, scope)) return;
      const line = n.loc?.start.line ?? 1;
      const callWaiver = checkInlineWaiver(ctx.commentLines, line, line, null);
      if (!callWaiver?.ok) {
        const resolved = resolveCallProof(ctx, n, scope, visiting, depth, true);
        if (resolved) { found = resolved; return; }
      }
      if (c && (c.type === 'ArrowFunctionExpression' || c.type === 'FunctionExpression')) {
        walk(c.body, createFunctionScope(c, scope, ctx.imports), astDepth + 1, null);
        if (found) return;
      }
    }
    for (const [k, v] of Object.entries(n)) {
      if (k === 'loc' || k === 'start' || k === 'end' || k === 'type' || k === 'params') continue;
      if (v && typeof v === 'object') { walk(v, scope, astDepth + 1, stmts); if (found) return; }
    }
  };

  const bodyStmts = (fnNode.body as AstNode | undefined)?.type === 'BlockStatement' && Array.isArray((fnNode.body as AstNode).body)
    ? ((fnNode.body as AstNode).body as AstNode[]) : null;
  walk(fnNode.body, fnScope, 0, bodyStmts);
  visiting.delete(fnNode);
  if (ctx.steps < MAX_WALK_STEPS && (found !== null || visiting.size === 0)) {
    setWrapperMemo(ctx, fnNode, depth, found);
  }
  return found;
}

const MAX_ALIAS_HOPS = 8;

function resolveDefToProof(
  ctx: WalkCtx, def: LocalDef, call: AstNode | null,
  visiting: Set<AstNode>, depth: number, allowInjected: boolean,
  visitedAliases: Set<LocalDef> = new Set(),
): SinkProof | null {
  if (def.kind === 'promisify' && def.sinkName) {
    const cmd = call ? extractCommandFromCall(call, def.sinkName, true)
      : { args: [], rawCallee: `${def.sinkName}(...)`, isBatch: false, hasChunkSpreadOrJoin: false, isAsyncSink: true };
    const spans = [...(def.node ? [nodeSpan(def.node)] : []), ...(call ? [nodeSpan(call)] : [])];
    return { sinkName: def.sinkName, steps: [`${def.name}(...)`, cmd.rawCallee], cmd, sinkSpans: spans, wrapperFns: [] };
  }
  if (def.kind === 'alias' && def.aliasTarget && def.scope && depth < MAX_WRAPPER_HOPS) {
    if (visitedAliases.has(def) || visitedAliases.size >= MAX_ALIAS_HOPS) return null;
    visitedAliases.add(def);
    try {
      const synth: AstNode = call
        ? { type: 'CallExpression', callee: def.aliasTarget, arguments: call.arguments ?? [], loc: call.loc }
        : { type: 'CallExpression', callee: def.aliasTarget, arguments: [], loc: def.node?.loc };
      return resolveCallProof(ctx, synth, def.scope, visiting, depth, allowInjected, visitedAliases);
    } finally {
      visitedAliases.delete(def);
    }
  }
  if (depth >= MAX_WRAPPER_HOPS) return null;
  if (def.kind === 'factory-call' && def.factoryName && def.scope) {
    const fDef = lookupDef(def.scope, def.factoryName);
    if (fDef?.kind === 'fn' && fDef.returnedFn && fDef.scope) {
      const outerScope = createFunctionScope(fDef.node!, fDef.scope, ctx.imports);
      const inner = resolveFunctionWrapper(ctx, fDef.returnedFn, outerScope, outerScope.ownerClass, visiting, depth + 1);
      if (inner) {
        return {
          sinkName: inner.sinkName,
          steps: [`${def.name}(...)`, ...inner.steps],
          cmd: call ? mergeCommandEvidence(inner.cmd, call) : inner.cmd,
          sinkSpans: inner.sinkSpans,
          wrapperFns: [fDef.returnedFn, ...inner.wrapperFns],
        };
      }
    }
    return null;
  }
  if (def.kind === 'fn' && def.node && def.scope) {
    const inner = resolveFunctionWrapper(ctx, def.node, def.scope, def.scope.ownerClass, visiting, depth + 1);
    if (!inner) return null;
    const caller = call ? extractCallerArgs(call) : null;
    const label = caller && (caller.args.length || caller.stringArgs.length) ? `${def.name}(${caller.argPreview})` : `${def.name}(...)`;
    return {
      sinkName: inner.sinkName,
      steps: [label, ...inner.steps],
      cmd: call ? mergeCommandEvidence(inner.cmd, call) : inner.cmd,
      sinkSpans: inner.sinkSpans,
      wrapperFns: [def.node, ...inner.wrapperFns],
    };
  }
  return null;
}

function resolveCallProof(
  ctx: WalkCtx, call: AstNode, scope: Scope,
  visiting: Set<AstNode>, depth: number, allowInjected: boolean,
  visitedAliases: Set<LocalDef> = new Set(),
): SinkProof | null {
  if (++ctx.steps > MAX_WALK_STEPS) return null;
  const direct = matchDirectSink(call, scope, ctx.imports);
  if (direct) return direct;
  if (call.type === 'TaggedTemplateExpression') return null;
  const callee = unwrap(call.callee);
  if (!callee) return null;

  if (callee.type === 'Identifier' && typeof callee.name === 'string') {
    const def = lookupDef(scope, callee.name);
    if (def) {
      if (def.kind === 'param') return allowInjected ? matchInjectedCliRunner(call, scope) : null;
      return resolveDefToProof(ctx, def, call, visiting, depth, allowInjected, visitedAliases);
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
        const inner = resolveFunctionWrapper(ctx, mNode, clsDef.scope, scope.ownerClass, visiting, depth + 1);
        return inner ? {
          sinkName: inner.sinkName, steps: [`this.${prop}(...)`, ...inner.steps],
          cmd: mergeCommandEvidence(inner.cmd, call), sinkSpans: inner.sinkSpans, wrapperFns: [mNode, ...inner.wrapperFns],
        } : null;
      }
    }
    const objName = idName(obj);
    if (objName && depth < MAX_WRAPPER_HOPS) {
      const objDef = lookupDef(scope, objName);
      if (objDef?.kind === 'class-or-obj' && objDef.methods?.has(prop)) {
        const mNode = objDef.methods.get(prop)!;
        const inner = resolveFunctionWrapper(ctx, mNode, objDef.scope ?? scope, scope.ownerClass, visiting, depth + 1);
        return inner ? {
          sinkName: inner.sinkName, steps: [`${objName}.${prop}(...)`, ...inner.steps],
          cmd: mergeCommandEvidence(inner.cmd, call), sinkSpans: inner.sinkSpans, wrapperFns: [mNode, ...inner.wrapperFns],
        } : null;
      }
    }
    return allowInjected ? matchInjectedCliRunner(call, scope) : null;
  }
  return null;
}

/**
 * Inspect a same-file helper function (1-2 hops) to find parameter indices invoked as
 * callbacks inside an input-sized loop or concurrent worker pool (e.g. mapLimit, runPool).
 */
function getHoMemo(ctx: WalkCtx, fnNode: AstNode, depth: number): Map<number, HigherOrderLoopMeta> | undefined {
  return ctx.hoMemo.get(fnNode)?.get(depth);
}

function setHoMemo(ctx: WalkCtx, fnNode: AstNode, depth: number, value: Map<number, HigherOrderLoopMeta>): void {
  let byDepth = ctx.hoMemo.get(fnNode);
  if (!byDepth) { byDepth = new Map(); ctx.hoMemo.set(fnNode, byDepth); }
  byDepth.set(depth, value);
}

function resolveHigherOrderLoopParams(
  ctx: WalkCtx, fnNode: AstNode, parentScope: Scope, visiting: Set<AstNode>, depth: number,
): Map<number, HigherOrderLoopMeta> {
  const cached = getHoMemo(ctx, fnNode, depth);
  if (cached) return cached;
  const empty = new Map<number, HigherOrderLoopMeta>();
  if (depth > MAX_WRAPPER_HOPS || visiting.has(fnNode) || ctx.steps >= MAX_WALK_STEPS) return empty;
  const params = Array.isArray(fnNode.params) ? (fnNode.params as AstNode[]) : [];
  const paramIndexByName = new Map<string, number>();
  for (let i = 0; i < params.length; i++) {
    const raw = params[i]!;
    const p = raw.type === 'AssignmentPattern' ? (raw.left as AstNode) : raw;
    const nm = idName(p);
    if (nm) paramIndexByName.set(nm, i);
  }
  if (paramIndexByName.size === 0) { setHoMemo(ctx, fnNode, depth, empty); return empty; }

  visiting.add(fnNode);
  const fnScope = createFunctionScope(fnNode, parentScope, ctx.imports, false);
  const result = new Map<number, HigherOrderLoopMeta>();
  const scannedNested = new Set<AstNode>();
  let hasConcurrentPoolSignal = false;

  const scan = (node: unknown, scope: Scope, inLoop: HigherOrderLoopMeta | null, astDepth: number): void => {
    if (!node || typeof node !== 'object' || astDepth > MAX_AST_DEPTH || ++ctx.steps > MAX_WALK_STEPS) return;
    if (Array.isArray(node)) { for (const x of node) scan(x, scope, inLoop, astDepth + 1); return; }
    const n = node as AstNode;
    if (n.type === 'BlockStatement' && Array.isArray(n.body)) {
      const child: Scope = { parent: scope, defs: new Map(), ownerClass: scope.ownerClass };
      collectScopeDefs(n.body as AstNode[], child, ctx.imports);
      for (const st of n.body as AstNode[]) scan(st, child, inLoop, astDepth + 1);
      return;
    }
    if (n.type === 'ForOfStatement' || n.type === 'ForInStatement' || n.type === 'ForStatement'
      || n.type === 'WhileStatement' || n.type === 'DoWhileStatement') {
      const suppressed = isSuppressedLoopNode(n, scope, null);
      const kind: SubprocessLoopKind = n.type === 'ForOfStatement' ? 'for-of'
        : n.type === 'ForInStatement' ? 'for-in'
          : n.type === 'ForStatement' ? 'for'
            : n.type === 'WhileStatement' ? 'while' : 'do-while';
      const nextKind: SubprocessLoopKind = hasConcurrentPoolSignal && kind === 'while' ? 'worker-pool' : kind;
      const nextLoop: HigherOrderLoopMeta | null = suppressed ? inLoop : { kind: nextKind, concurrent: hasConcurrentPoolSignal };
      scan(n.body, scope, nextLoop, astDepth + 1);
      return;
    }
    if (n.type === 'CallExpression' || n.type === 'OptionalCallExpression') {
      const callee = unwrap(n.callee);
      const args = Array.isArray(n.arguments) ? (n.arguments as AstNode[]) : [];
      if (callee?.type === 'MemberExpression' && idName(callee.object) === 'Promise' && PROMISE_AGG_METHODS.has(propKeyName(callee.property, Boolean(callee.computed)) ?? '')) {
        hasConcurrentPoolSignal = true;
        for (const a of args) scan(a, scope, inLoop, astDepth + 1);
        return;
      }
      if (callee?.type === 'MemberExpression' && idName(callee.object) === 'Array' && propKeyName(callee.property, Boolean(callee.computed)) === 'from' && args.length >= 2) {
        hasConcurrentPoolSignal = true;
        const cb = unwrap(args[1]);
        if (cb && (cb.type === 'ArrowFunctionExpression' || cb.type === 'FunctionExpression')) {
          scan(cb.body, createFunctionScope(cb, scope, ctx.imports), inLoop, astDepth + 1);
        } else if (idName(cb)) {
          const workerDef = lookupDef(scope, idName(cb)!);
          if (workerDef?.kind === 'fn' && workerDef.node && workerDef.scope) {
            scan(workerDef.node.body, createFunctionScope(workerDef.node, workerDef.scope, ctx.imports), inLoop, astDepth + 1);
          }
        }
        return;
      }
      if (callee?.type === 'MemberExpression' || callee?.type === 'OptionalMemberExpression') {
        const prop = propKeyName(callee.property, Boolean(callee.computed));
        const iterKind = prop ? ITER_METHODS.get(prop) : undefined;
        if (iterKind && args.length >= 1 && !isSmallLiteralArrayExpr(callee.object, scope)) {
          const cb = unwrap(args[0]);
          const cbName = idName(cb);
          const meta: HigherOrderLoopMeta = {
            kind: hasConcurrentPoolSignal && (iterKind === 'array-map' || iterKind === 'array-flatMap') ? 'promise-all-map' : iterKind,
            concurrent: hasConcurrentPoolSignal || Boolean(cb?.async),
          };
          if (cbName && paramIndexByName.has(cbName)) {
            result.set(paramIndexByName.get(cbName)!, meta);
          } else if (cb && (cb.type === 'ArrowFunctionExpression' || cb.type === 'FunctionExpression')) {
            scan(cb.body, createFunctionScope(cb, scope, ctx.imports), meta, astDepth + 1);
          }
          return;
        }
      }
      const cName = idName(callee);
      if (cName && paramIndexByName.has(cName) && inLoop) {
        const idx = paramIndexByName.get(cName)!;
        const prev = result.get(idx);
        const eff: HigherOrderLoopMeta = hasConcurrentPoolSignal
          ? { kind: inLoop.kind === 'while' || inLoop.kind === 'for' ? 'worker-pool' : 'promise-all-map', concurrent: true }
          : inLoop;
        if (!prev || (!prev.concurrent && eff.concurrent)) result.set(idx, eff);
      } else if (cName && depth < MAX_WRAPPER_HOPS) {
        const def = lookupDef(scope, cName);
        if (def?.kind === 'fn' && def.node && def.scope && def.node !== fnNode) {
          const innerParams = resolveHigherOrderLoopParams(ctx, def.node, def.scope, visiting, depth + 1);
          for (const [innerIdx, meta] of innerParams) {
            const argNode = unwrap(args[innerIdx]);
            const argName = idName(argNode);
            const effMeta: HigherOrderLoopMeta = hasConcurrentPoolSignal ? { kind: 'worker-pool', concurrent: true } : meta;
            if (argName && paramIndexByName.has(argName)) {
              result.set(paramIndexByName.get(argName)!, effMeta);
            } else if (argNode && (argNode.type === 'ArrowFunctionExpression' || argNode.type === 'FunctionExpression')) {
              scan(argNode.body, createFunctionScope(argNode, scope, ctx.imports, false), effMeta, astDepth + 1);
            }
          }
          if ((def.scope === fnScope || def.scope.parent === fnScope) && !scannedNested.has(def.node)) {
            scannedNested.add(def.node);
            scan(def.node.body, createFunctionScope(def.node, def.scope, ctx.imports, false), inLoop, astDepth + 1);
          }
        }
      }
      for (const a of args) scan(a, scope, inLoop, astDepth + 1);
      return;
    }
    if (n.type === 'FunctionDeclaration' || n.type === 'ArrowFunctionExpression' || n.type === 'FunctionExpression') {
      if (n !== fnNode && !scannedNested.has(n)) {
        scannedNested.add(n);
        scan(n.body, createFunctionScope(n, scope, ctx.imports, false), inLoop, astDepth + 1);
      }
      return;
    }
    for (const [k, v] of Object.entries(n)) {
      if (k === 'loc' || k === 'start' || k === 'end' || k === 'type' || k === 'params') continue;
      if (v && typeof v === 'object') scan(v, scope, inLoop, astDepth + 1);
    }
  };

  scan(fnNode.body, fnScope, null, 0);
  if (hasConcurrentPoolSignal) {
    for (const [k, v] of result) {
      if (!v.concurrent) result.set(k, { kind: v.kind === 'while' || v.kind === 'for' ? 'worker-pool' : 'promise-all-map', concurrent: true });
    }
  }
  visiting.delete(fnNode);
  if (ctx.steps < MAX_WALK_STEPS && (result.size > 0 || visiting.size === 0)) {
    setHoMemo(ctx, fnNode, depth, result);
  }
  return result;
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

function findSmallInitializedCounterNames(
  forInit: AstNode | null, parentStmts: AstNode[] | null, loopNode: AstNode, scope: Scope,
): Set<string> {
  const names = new Set<string>();
  const scanDecl = (st: AstNode | null) => {
    if (!st || st.type !== 'VariableDeclaration' || !Array.isArray(st.declarations)) return;
    for (const d of st.declarations as AstNode[]) {
      const nm = idName(d.id);
      if (!nm) continue;
      const v = numericLiteralValue(d.init, scope);
      if (v !== null && v >= 0 && v <= SMALL_FIXED_MAX) names.add(nm);
    }
  };
  scanDecl(forInit);
  if (parentStmts) {
    for (const st of parentStmts) {
      if (st === loopNode) break;
      scanDecl(st);
    }
  }
  return names;
}

function stmtAlwaysExitsOrContinues(node: AstNode | null | undefined, target: 'exit' | 'continue'): boolean {
  if (!node) return false;
  if (target === 'continue') {
    if (node.type === 'ContinueStatement') return true;
    if (node.type === 'BlockStatement' && Array.isArray(node.body)) {
      return (node.body as AstNode[]).some(s => s.type === 'ContinueStatement');
    }
    return false;
  }
  if (node.type === 'BreakStatement' || node.type === 'ReturnStatement' || node.type === 'ThrowStatement') return true;
  if (node.type === 'BlockStatement' && Array.isArray(node.body)) {
    return (node.body as AstNode[]).some(s => s.type === 'BreakStatement' || s.type === 'ReturnStatement' || s.type === 'ThrowStatement');
  }
  return false;
}

/**
 * Recognizes bounded retry/backoff loops (exit-on-bound and continue-on-bound).
 * Restricted to proven counter/retry variables — never arbitrary expressions like r.status === 1.
 */
function hasSmallRetryLoopGuard(
  body: AstNode | null, scope: Scope, forInit: AstNode | null, parentStmts: AstNode[] | null, loopNode: AstNode, depth = 0,
): boolean {
  if (depth > 32 || !body || body.type !== 'BlockStatement' || !Array.isArray(body.body)) return false;
  const initCounters = findSmallInitializedCounterNames(forInit, parentStmts, loopNode, scope);
  const isCounterId = (n: AstNode | null): boolean => {
    const nm = idName(n);
    return !!nm && (initCounters.has(nm) || RETRY_COUNTER_NAME_RE.test(nm));
  };
  const checkExitBound = (expr: AstNode | null, d = 0): boolean => {
    if (!expr || d > 64) return false;
    if (expr.type === 'LogicalExpression' && expr.operator === '||') return checkExitBound(unwrap(expr.left), d + 1) || checkExitBound(unwrap(expr.right), d + 1);
    if (expr.type === 'BinaryExpression' && (expr.operator === '>=' || expr.operator === '>' || expr.operator === '===' || expr.operator === '==')) {
      const rhs = numericLiteralValue(expr.right, scope);
      return isCounterId(unwrap(expr.left)) && rhs !== null && rhs >= 1 && rhs <= SMALL_FIXED_MAX;
    }
    return false;
  };
  const checkContinueBound = (expr: AstNode | null, d = 0): boolean => {
    if (!expr || d > 64) return false;
    if (expr.type === 'LogicalExpression' && expr.operator === '&&') return checkContinueBound(unwrap(expr.left), d + 1) || checkContinueBound(unwrap(expr.right), d + 1);
    if (expr.type === 'BinaryExpression' && (expr.operator === '<' || expr.operator === '<=')) {
      const rhs = numericLiteralValue(expr.right, scope);
      return isCounterId(unwrap(expr.left)) && rhs !== null && rhs >= 1 && rhs <= SMALL_FIXED_MAX;
    }
    return false;
  };
  const stmts = body.body as AstNode[];
  for (let i = 0; i < stmts.length; i++) {
    const stmt = stmts[i]!;
    if (stmt.type === 'IfStatement') {
      const cons = stmt.consequent as AstNode | undefined;
      if (stmtAlwaysExitsOrContinues(cons, 'exit') && checkExitBound(unwrap(stmt.test))) return true;
      if (stmtAlwaysExitsOrContinues(cons, 'continue') && checkContinueBound(unwrap(stmt.test))) {
        const restExits = stmtAlwaysExitsOrContinues(stmt.alternate as AstNode | undefined, 'exit')
          || stmts.slice(i + 1).some(s => stmtAlwaysExitsOrContinues(s, 'exit'));
        if (restExits) return true;
      }
    } else if (stmt.type === 'TryStatement') {
      const catchBody = (stmt.handler as AstNode | undefined)?.body as AstNode | undefined;
      if (catchBody && hasSmallRetryLoopGuard(catchBody, scope, forInit, parentStmts, loopNode, depth + 1)) return true;
    }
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

type BlockExit = { kind: 'none' | 'fn-exit' | 'break'; label?: string };
const NO_EXIT: BlockExit = { kind: 'none' };

function containsUnloopedContinue(node: unknown, ctx: WalkCtx, depth = 0): boolean {
  if (!node || typeof node !== 'object' || depth > 16 || ++ctx.steps > MAX_WALK_STEPS) return false;
  if (Array.isArray(node)) return node.some(x => containsUnloopedContinue(x, ctx, depth + 1));
  const n = node as AstNode;
  if (n.type === 'ContinueStatement') return true;
  if (n.type === 'ForStatement' || n.type === 'ForOfStatement' || n.type === 'ForInStatement'
    || n.type === 'WhileStatement' || n.type === 'DoWhileStatement'
    || n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression') return false;
  for (const [k, v] of Object.entries(n)) {
    if (k === 'loc' || k === 'start' || k === 'end' || k === 'type') continue;
    if (v && typeof v === 'object' && containsUnloopedContinue(v, ctx, depth + 1)) return true;
  }
  return false;
}

/** O(K) precomputation of per-statement exits for an if-branch block, bounded by MAX_WALK_STEPS. */
function computeBlockExits(stmts: AstNode[], ctx: WalkCtx): BlockExit[] {
  const k = stmts.length;
  const exits: BlockExit[] = new Array<BlockExit>(k).fill(NO_EXIT);
  let firstContinue = k;
  for (let i = 0; i < k; i++) {
    if (ctx.steps >= MAX_WALK_STEPS) return exits;
    const st = stmts[i]!;
    if (st.type === 'ContinueStatement' || containsUnloopedContinue(st, ctx)) {
      firstContinue = i;
      break;
    }
  }
  let nextExit: BlockExit = NO_EXIT;
  for (let i = firstContinue - 1; i >= 0; i--) {
    const st = stmts[i]!;
    if (st.type === 'ReturnStatement' || st.type === 'ThrowStatement') nextExit = { kind: 'fn-exit' };
    else if (st.type === 'BreakStatement') nextExit = { kind: 'break', label: idName(st.label) ?? undefined };
    exits[i] = nextExit;
  }
  return exits;
}

function popLoopsOnExit(loops: LoopFrame[], exit: { kind: 'none' | 'fn-exit' | 'break'; label?: string }): LoopFrame[] {
  if (exit.kind === 'none') return loops;
  if (exit.kind === 'fn-exit') return [];
  if (exit.label) {
    for (let i = loops.length - 1; i >= 0; i--) {
      if (loops[i]!.label === exit.label) return loops.slice(0, i);
    }
    return loops;
  }
  for (let i = loops.length - 1; i >= 0; i--) {
    if (IMPERATIVE_LOOPS.has(loops[i]!.kind)) return loops.slice(0, i);
  }
  return loops;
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
      ? `${prefix}batch items into one git ${sanitizeDisplay(sub, 32)} invocation (--batch, --stdin, or batched path/ref arguments) outside the loop`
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
  const rawCandidates = [callLine, callLine - 1, loopHeaderLine, loopHeaderLine - 1];
  const seen = new Set<number>();
  for (const ln of rawCandidates) {
    if (ln < 1 || seen.has(ln)) continue;
    if (addedLines && !addedLines.has(ln)) continue;
    seen.add(ln);
    for (const text of commentLines.get(ln) ?? []) {
      const m = INLINE_WAIVER_RE.exec(text);
      if (!m) continue;
      const reason = sanitizeDisplay(m[1]!.replace(/\*\/\s*$/, ''), 200);
      return (!reason || reason.startsWith('*') || nonWsLen(reason) < MIN_WAIVER_NON_WS) ? { ok: false } : { ok: true, reason };
    }
  }
  return null;
}

function spanTouchesAddedLines(span: LineSpan, addedLines: ReadonlySet<number> | null): boolean {
  if (!addedLines) return true;
  for (let ln = span.start; ln <= span.end; ln++) if (addedLines.has(ln)) return true;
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

function emitFinding(
  ctx: WalkCtx, callNode: AstNode, proof: SinkProof, loops: readonly LoopFrame[],
  enclosingSymbol: string, enclosingFn: AstNode | null,
): void {
  const inputLoops = loops.filter(l => l.inputSized);
  if (inputLoops.length === 0) return;
  const innerLoop = inputLoops[inputLoops.length - 1]!;

  if (proof.cmd.isBatch && (innerLoop.strideLoop || proof.cmd.hasChunkSpreadOrJoin)) return;
  if (innerLoop.strideLoop && proof.cmd.hasChunkSpreadOrJoin) return;

  const touched = ctx.addedSet === null
    || spanTouchesAddedLines(nodeSpan(callNode), ctx.addedSet)
    || inputLoops.some(l => spanTouchesAddedLines(l.headerSpan, ctx.addedSet))
    || proof.sinkSpans.some(s => spanTouchesAddedLines(s, ctx.addedSet));
  if (!touched) return;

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
  const safeSymbol = sanitizeDisplay(enclosingSymbol, 80);
  const subprocessCallee = sanitizeDisplay(proof.steps.join(' -> '), 140);
  const chain = sanitizeDisplay(`${loopKindDisplay(effectiveKind)} -> ${subprocessCallee}`, 180);
  const alternative = checkBatchAlternative(proof.cmd, concurrent);
  const shortWaiverNote = waiver && !waiver.ok ? ' (diff-guard-ok needs a reason >=10 chars)' : '';
  const detail = sanitizeDisplay(`${chain} in ${safeSymbol} — ${alternative}${shortWaiverNote}`, 320);

  const finding: SubprocessLoopFinding = {
    path: ctx.file, file: ctx.file, line, column, severity: 'warn',
    category: 'subprocess-loop', rule: 'subprocess-loop',
    symbol: safeSymbol, loop_kind: effectiveKind, subprocess_callee: subprocessCallee,
    chain, batch_alternative: alternative, detail,
    ...(concurrent ? { concurrent: true } : {}),
  };
  if (waiver && waiver.ok) {
    ctx.waived.push({ ...finding, waived: { marker: 'diff-guard-ok', reason: waiver.reason } });
    ctx.explain.push(`diff-guard: ${ctx.file}:${line} subprocess-loop waived: ${waiver.reason}`);
  } else {
    if (ctx.seenLoopIds.has(innerLoop.loopId)) return;
    ctx.seenLoopIds.add(innerLoop.loopId);
    ctx.activeRecords.push({ finding, enclosingFn, wrapperFns: proof.wrapperFns, loopId: innerLoop.loopId });
  }
}

function walkCallExpression(
  ctx: WalkCtx, n: AstNode, scope: Scope, loops: LoopFrame[], enclosingSymbol: string,
  enclosingFn: AstNode | null, parentStmts: AstNode[] | null, inPromiseAgg: boolean, astDepth: number,
): void {
  const callee = unwrap(n.callee), args = Array.isArray(n.arguments) ? (n.arguments as AstNode[]) : [];
  const line = n.loc?.start.line ?? 1;
  const loopId = ++ctx.nextLoopId;

  if (callee?.type === 'MemberExpression' && idName(callee.object) === 'Promise' && PROMISE_AGG_METHODS.has(propKeyName(callee.property, Boolean(callee.computed)) ?? '')) {
    for (const a of args) walkAst(ctx, a, scope, loops, enclosingSymbol, enclosingFn, parentStmts, true, false, astDepth + 1);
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
    walkAst(ctx, target, scope, loops, enclosingSymbol, enclosingFn, parentStmts, false, false, astDepth + 1);
    const frame: LoopFrame = {
      loopId, kind: inPromiseAgg ? 'promise-all-map' : 'array-map', headerLine: line, headerSpan: { start: line, end: line },
      inputSized: !smallFixed && !isWorkerOuter, concurrent: inPromiseAgg || Boolean(cb?.async), strideLoop: false, isWorkerOuter,
    };
    if (cb && (cb.type === 'ArrowFunctionExpression' || cb.type === 'FunctionExpression')) {
      walkAst(ctx, cb.body, createFunctionScope(cb, scope, ctx.imports), [...loops, frame], enclosingSymbol, enclosingFn, null, false, false, astDepth + 1);
    } else if (cb && frame.inputSized) {
      const proof = resolveCallProof(ctx, { type: 'CallExpression', callee: cb, arguments: [], loc: n.loc }, scope, new Set(), 0, true);
      if (proof) emitFinding(ctx, n, proof, [...loops, frame], enclosingSymbol, enclosingFn);
    }
    return;
  }

  if (callee && (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression')) {
    const prop = propKeyName(callee.property, Boolean(callee.computed));
    if (prop && EVENT_LISTENER_METHODS.has(prop)) {
      walkAst(ctx, callee.object, scope, loops, enclosingSymbol, enclosingFn, parentStmts, false, false, astDepth + 1);
      return;
    }
    const iterKind = prop ? ITER_METHODS.get(prop) : undefined;
    if (iterKind && args.length >= 1) {
      walkAst(ctx, callee.object, scope, loops, enclosingSymbol, enclosingFn, parentStmts, false, false, astDepth + 1);
      const cb = unwrap(args[0]);
      const isPromiseMap = inPromiseAgg && (iterKind === 'array-map' || iterKind === 'array-flatMap');
      const frame: LoopFrame = {
        loopId, kind: isPromiseMap ? 'promise-all-map' : iterKind, headerLine: line, headerSpan: { start: line, end: line },
        inputSized: !isSmallLiteralArrayExpr(callee.object, scope),
        concurrent: isPromiseMap || Boolean(cb?.async), strideLoop: false, isWorkerOuter: false,
      };
      if (cb && (cb.type === 'ArrowFunctionExpression' || cb.type === 'FunctionExpression')) {
        walkAst(ctx, cb.body, createFunctionScope(cb, scope, ctx.imports), [...loops, frame], enclosingSymbol, enclosingFn, null, false, false, astDepth + 1);
      } else if (cb && frame.inputSized) {
        const targetExpr = (cb.type === 'CallExpression' && (cb.callee as AstNode | undefined)?.type === 'MemberExpression'
          && propKeyName((cb.callee as AstNode).property, Boolean((cb.callee as AstNode).computed)) === 'bind')
          ? (unwrap((cb.callee as AstNode).object) ?? cb) : cb;
        const proof = resolveCallProof(ctx, { type: 'CallExpression', callee: targetExpr, arguments: [], loc: n.loc }, scope, new Set(), 0, true);
        if (proof) emitFinding(ctx, n, proof, [...loops, frame], enclosingSymbol, enclosingFn);
      }
      for (let i = 1; i < args.length; i++) walkAst(ctx, args[i], scope, loops, enclosingSymbol, enclosingFn, parentStmts, false, false, astDepth + 1);
      return;
    }
  }

  const cName = idName(callee);
  const hasCallbackArg = args.some(a => {
    const u = unwrap(a);
    return !!u && (u.type === 'ArrowFunctionExpression' || u.type === 'FunctionExpression' || u.type === 'Identifier' || u.type === 'MemberExpression');
  });
  if (cName && args.length >= 1 && hasCallbackArg) {
    let hoParams: Map<number, HigherOrderLoopMeta> | null = null;
    const impPool = ctx.imports.poolHelperImports.get(cName);
    if (impPool) {
      hoParams = new Map([[impPool.cbIndex, { kind: impPool.kind, concurrent: true }]]);
    } else {
      const def = lookupDef(scope, cName);
      if (def?.kind === 'fn' && def.node && def.scope) {
        const resolved = resolveHigherOrderLoopParams(ctx, def.node, def.scope, new Set(), 0);
        if (resolved.size > 0) hoParams = resolved;
      }
    }
    if (hoParams && hoParams.size > 0) {
      const smallInput = args.some((a, idx) => !hoParams!.has(idx) && isSmallLiteralArrayExpr(a, scope));
      for (let i = 0; i < args.length; i++) {
        const meta = hoParams.get(i);
        if (!meta) {
          walkAst(ctx, args[i], scope, loops, enclosingSymbol, enclosingFn, parentStmts, false, false, astDepth + 1);
          continue;
        }
        const cb = unwrap(args[i]);
        const frame: LoopFrame = {
          loopId: ++ctx.nextLoopId, kind: meta.kind, headerLine: line, headerSpan: { start: line, end: line },
          inputSized: !smallInput, concurrent: meta.concurrent || Boolean(cb?.async), strideLoop: false, isWorkerOuter: false,
        };
        if (cb && (cb.type === 'ArrowFunctionExpression' || cb.type === 'FunctionExpression')) {
          walkAst(ctx, cb.body, createFunctionScope(cb, scope, ctx.imports), [...loops, frame], enclosingSymbol, enclosingFn, null, false, false, astDepth + 1);
        } else if (cb && frame.inputSized) {
          const proof = resolveCallProof(ctx, { type: 'CallExpression', callee: cb, arguments: [], loc: n.loc }, scope, new Set(), 0, true);
          if (proof) emitFinding(ctx, n, proof, [...loops, frame], enclosingSymbol, enclosingFn);
        }
      }
      return;
    }
  }

  if (loops.some(l => l.inputSized)) {
    const proof = resolveCallProof(ctx, n, scope, new Set(), 0, true);
    if (proof) {
      emitFinding(ctx, n, proof, loops, enclosingSymbol, enclosingFn);
      for (const a of args) walkAst(ctx, a, scope, loops, enclosingSymbol, enclosingFn, parentStmts, false, false, astDepth + 1);
      return;
    }
  }

  walkAst(ctx, callee, scope, loops, enclosingSymbol, enclosingFn, parentStmts, false, false, astDepth + 1);
  const isLimiter = (!!cName && /limit|pool|queue|throttle|semaphore|schedule|enqueue/i.test(cName))
    || (callee?.type === 'MemberExpression' && /run|add|push|enqueue|schedule|exec|limit/i.test(propKeyName(callee.property, Boolean(callee.computed)) ?? '')
      && /pool|queue|limit|tasks|workers|semaphore/i.test(idName(callee.object) ?? ''));
  const argLoops = isLimiter && loops.some(l => l.inputSized)
    ? loops.map((l, idx) => idx === loops.length - 1 ? { ...l, concurrent: true } : l) : loops;
  for (const a of args) {
    const u = unwrap(a);
    if (u && (u.type === 'ArrowFunctionExpression' || u.type === 'FunctionExpression')) {
      walkAst(ctx, u.body, createFunctionScope(u, scope, ctx.imports), argLoops, enclosingSymbol, enclosingFn, null, false, false, astDepth + 1);
    } else {
      walkAst(ctx, a, scope, argLoops, enclosingSymbol, enclosingFn, parentStmts, false, false, astDepth + 1);
    }
  }
}

function walkAst(
  ctx: WalkCtx, node: unknown, scope: Scope, loops: LoopFrame[], enclosingSymbol: string,
  enclosingFn: AstNode | null, parentStmts: AstNode[] | null, inPromiseAgg: boolean,
  inIfBranch = false, astDepth = 0, pendingLabel?: string,
): void {
  if (!node || typeof node !== 'object' || astDepth > MAX_AST_DEPTH || ++ctx.steps > MAX_WALK_STEPS) return;
  if (Array.isArray(node)) {
    for (const x of node) walkAst(ctx, x, scope, loops, enclosingSymbol, enclosingFn, parentStmts, inPromiseAgg, false, astDepth + 1);
    return;
  }
  const n = node as AstNode, line = n.loc?.start.line ?? 1;

  if (n.type === 'LabeledStatement') {
    walkAst(ctx, n.body, scope, loops, enclosingSymbol, enclosingFn, parentStmts, inPromiseAgg, false, astDepth + 1, idName(n.label) ?? undefined);
    return;
  }
  if (n.type === 'BlockStatement' && Array.isArray(n.body)) {
    const child: Scope = { parent: scope, defs: new Map(), ownerClass: scope.ownerClass };
    const stmts = n.body as AstNode[];
    collectScopeDefs(stmts, child, ctx.imports);
    const innermost = loops.at(-1);
    const canEarlyExit = inIfBranch && !!innermost && IMPERATIVE_LOOPS.has(innermost.kind);
    const blockExits = canEarlyExit ? computeBlockExits(stmts, ctx) : null;
    for (let i = 0; i < stmts.length; i++) {
      if (ctx.steps > MAX_WALK_STEPS) break;
      const stLoops = blockExits ? popLoopsOnExit(loops, blockExits[i]!) : loops;
      walkAst(ctx, stmts[i], child, stLoops, enclosingSymbol, enclosingFn, stmts, false, false, astDepth + 1);
    }
    return;
  }
  if (n.type === 'IfStatement') {
    walkAst(ctx, n.test, scope, loops, enclosingSymbol, enclosingFn, parentStmts, false, false, astDepth + 1);
    const walkBranch = (b: unknown) => {
      const u = b && typeof b === 'object' ? (b as AstNode) : null;
      if (!u) return;
      if (u.type === 'BlockStatement') walkAst(ctx, u, scope, loops, enclosingSymbol, enclosingFn, null, false, true, astDepth + 1);
      else walkAst(ctx, u, scope, loops, enclosingSymbol, enclosingFn, parentStmts, false, false, astDepth + 1);
    };
    walkBranch(n.consequent);
    walkBranch(n.alternate);
    return;
  }
  if (n.type === 'FunctionDeclaration') {
    walkAst(ctx, n.body, createFunctionScope(n, scope, ctx.imports), [], idName(n.id) ?? enclosingSymbol, n, null, false, false, astDepth + 1);
    return;
  }
  if (n.type === 'ClassDeclaration' || n.type === 'ClassExpression') {
    const clsName = idName(n.id) ?? enclosingSymbol;
    const clsScope: Scope = { parent: scope, defs: new Map(), ownerClass: clsName };
    for (const m of Array.isArray((n.body as AstNode | undefined)?.body) ? ((n.body as AstNode).body as AstNode[]) : []) {
      const key = propKeyName(m.key, Boolean(m.computed)) ?? '<member>';
      if (m.type === 'ClassMethod' || m.type === 'ClassPrivateMethod') {
        walkAst(ctx, m.body, createFunctionScope(m, clsScope, ctx.imports), [], `${clsName}.${key}`, m, null, false, false, astDepth + 1);
      } else if (m.type === 'ClassProperty' || m.type === 'ClassPrivateProperty') {
        const fn = unwrapCallableInit(m.value as AstNode | null);
        if (fn) walkAst(ctx, fn.body, createFunctionScope(fn, clsScope, ctx.imports), [], `${clsName}.${key}`, fn, null, false, false, astDepth + 1);
        else walkAst(ctx, m.value, clsScope, [], `${clsName}.${key}`, null, null, false, false, astDepth + 1);
      }
    }
    return;
  }
  if (n.type === 'VariableDeclarator') {
    const varName = idName(n.id), fn = unwrapCallableInit(n.init as AstNode | null);
    if (fn) { walkAst(ctx, fn.body, createFunctionScope(fn, scope, ctx.imports), [], varName ?? enclosingSymbol, fn, null, false, false, astDepth + 1); return; }
    const nextAgg = !!varName && isPromiseAggVar(scope, varName);
    walkAst(ctx, n.init, scope, loops, varName && enclosingSymbol === '<module>' ? varName : enclosingSymbol, enclosingFn, parentStmts, nextAgg, false, astDepth + 1);
    return;
  }
  if (n.type === 'ObjectProperty') {
    const key = propKeyName(n.key, Boolean(n.computed)), fn = unwrapCallableInit(n.value as AstNode | null);
    if (fn) {
      walkAst(ctx, fn.body, createFunctionScope(fn, scope, ctx.imports), [], key ? (enclosingSymbol === '<module>' ? key : `${enclosingSymbol}.${key}`) : enclosingSymbol, fn, null, false, false, astDepth + 1);
      return;
    }
    walkAst(ctx, n.value, scope, loops, enclosingSymbol, enclosingFn, parentStmts, false, false, astDepth + 1);
    return;
  }
  if (n.type === 'ObjectMethod') {
    const key = propKeyName(n.key, Boolean(n.computed)) ?? '<method>';
    walkAst(ctx, n.body, createFunctionScope(n, scope, ctx.imports), [], enclosingSymbol === '<module>' ? key : `${enclosingSymbol}.${key}`, n, null, false, false, astDepth + 1);
    return;
  }
  if (n.type === 'ForOfStatement') {
    walkAst(ctx, n.right, scope, loops, enclosingSymbol, enclosingFn, parentStmts, false, false, astDepth + 1);
    walkAst(ctx, n.body, scope, [...loops, { loopId: ++ctx.nextLoopId, kind: 'for-of', headerLine: line, headerSpan: loopHeaderSpan(n), inputSized: !isSmallLiteralArrayExpr(n.right, scope), concurrent: false, strideLoop: false, isWorkerOuter: false, label: pendingLabel }], enclosingSymbol, enclosingFn, parentStmts, false, false, astDepth + 1);
    return;
  }
  if (n.type === 'ForInStatement') {
    walkAst(ctx, n.right, scope, loops, enclosingSymbol, enclosingFn, parentStmts, false, false, astDepth + 1);
    walkAst(ctx, n.body, scope, [...loops, { loopId: ++ctx.nextLoopId, kind: 'for-in', headerLine: line, headerSpan: loopHeaderSpan(n), inputSized: !isSmallLiteralObjectExpr(n.right, scope), concurrent: false, strideLoop: false, isWorkerOuter: false, label: pendingLabel }], enclosingSymbol, enclosingFn, parentStmts, false, false, astDepth + 1);
    return;
  }
  if (n.type === 'ForStatement') {
    const { inputSized: clsInput, strideLoop } = classifyForStatement(n, scope);
    const loopScope: Scope = { parent: scope, defs: new Map(), ownerClass: scope.ownerClass };
    if (n.init && (n.init as AstNode).type === 'VariableDeclaration') collectScopeDefs([n.init as AstNode], loopScope, ctx.imports);
    const retryGuarded = !isCollectionIterCond(unwrap(n.test)) && hasSmallRetryLoopGuard(n.body as AstNode | null, loopScope, n.init as AstNode | null, parentStmts, n);
    const inputSized = clsInput && !retryGuarded;
    walkAst(ctx, n.init, loopScope, loops, enclosingSymbol, enclosingFn, parentStmts, false, false, astDepth + 1);
    walkAst(ctx, n.body, loopScope, [...loops, { loopId: ++ctx.nextLoopId, kind: 'for', headerLine: line, headerSpan: loopHeaderSpan(n), inputSized, concurrent: false, strideLoop, isWorkerOuter: !inputSized, label: pendingLabel }], enclosingSymbol, enclosingFn, parentStmts, false, false, astDepth + 1);
    return;
  }
  if (n.type === 'WhileStatement' || n.type === 'DoWhileStatement') {
    const test = unwrap(n.test);
    const small = isSmallWhileCounter(test, scope, parentStmts, n)
      || (!isCollectionIterCond(test) && hasSmallRetryLoopGuard(n.body as AstNode | null, scope, null, parentStmts, n));
    walkAst(ctx, n.body, scope, [...loops, { loopId: ++ctx.nextLoopId, kind: n.type === 'WhileStatement' ? 'while' : 'do-while', headerLine: line, headerSpan: loopHeaderSpan(n), inputSized: !small, concurrent: false, strideLoop: false, isWorkerOuter: false, label: pendingLabel }], enclosingSymbol, enclosingFn, parentStmts, false, false, astDepth + 1);
    return;
  }
  if (n.type === 'TaggedTemplateExpression') {
    if (loops.some(l => l.inputSized)) {
      const proof = resolveCallProof(ctx, n, scope, new Set(), 0, true);
      if (proof) emitFinding(ctx, n, proof, loops, enclosingSymbol, enclosingFn);
    }
    walkAst(ctx, n.quasi, scope, loops, enclosingSymbol, enclosingFn, parentStmts, false, false, astDepth + 1);
    return;
  }
  if (n.type === 'CallExpression' || n.type === 'OptionalCallExpression') {
    walkCallExpression(ctx, n, scope, loops, enclosingSymbol, enclosingFn, parentStmts, inPromiseAgg, astDepth + 1);
    return;
  }
  if (n.type === 'NewExpression') {
    const isProm = idName(n.callee) === 'Promise';
    for (const a of Array.isArray(n.arguments) ? (n.arguments as AstNode[]) : []) {
      const u = unwrap(a);
      if (isProm && u && (u.type === 'ArrowFunctionExpression' || u.type === 'FunctionExpression')) {
        walkAst(ctx, u.body, createFunctionScope(u, scope, ctx.imports), loops, enclosingSymbol, enclosingFn, null, false, false, astDepth + 1);
      } else walkAst(ctx, a, scope, loops, enclosingSymbol, enclosingFn, parentStmts, false, false, astDepth + 1);
    }
    return;
  }
  if (n.type === 'ArrowFunctionExpression' || n.type === 'FunctionExpression') {
    walkAst(ctx, n.body, createFunctionScope(n, scope, ctx.imports), loops, enclosingSymbol, enclosingFn, null, false, false, astDepth + 1);
    return;
  }
  for (const [k, v] of Object.entries(n)) {
    if (k === 'loc' || k === 'start' || k === 'end' || k === 'type') continue;
    if (v && typeof v === 'object') walkAst(ctx, v, scope, loops, enclosingSymbol, enclosingFn, parentStmts, inPromiseAgg, false, astDepth + 1);
  }
}

/** Scan a single TS/JS or bun/node shebang file for subprocess-per-item loops (addedLines=null scans all lines). */
export function scanSubprocessLoopsInFile(params: {
  file: string;
  source: string;
  addedLines: ReadonlySet<number> | ReadonlyMap<number, string> | null;
}): SubprocessLoopFileResult {
  const file = normPath(params.file);
  if (!isSafeRepoRelativePath(file) || !isSubprocessLoopScannableFile(file, params.source) || isSubprocessLoopExcludedPath(file)) {
    return { findings: [], waived: [], explain: [] };
  }
  const addedSet: ReadonlySet<number> | null = params.addedLines === null
    ? null : params.addedLines instanceof Map ? new Set<number>(params.addedLines.keys()) : (params.addedLines as ReadonlySet<number>);
  if (addedSet !== null && addedSet.size === 0) return { findings: [], waived: [], explain: [] };
  if (!FAST_SINK_RE.test(params.source) || !FAST_LOOP_RE.test(params.source)) return { findings: [], waived: [], explain: [] };

  if (!loadBabelParser()) {
    return { findings: [], waived: [], explain: [`subprocess-loop: ${file} skipped (@babel/parser unavailable)`] };
  }
  const parsed = parseJsTs(file, params.source);
  if (!parsed) {
    return { findings: [], waived: [], explain: [`subprocess-loop: ${file} skipped (unparseable JS/TS)`] };
  }

  const imports = analyzeImports(parsed.program);
  const topStmts = Array.isArray(parsed.program.body) ? (parsed.program.body as AstNode[]) : [];
  const rootScope: Scope = { parent: null, defs: new Map() };
  collectScopeDefs(topStmts, rootScope, imports, true);

  const ctx: WalkCtx = {
    file, imports, commentLines: buildCommentLineMap(parsed.comments),
    addedSet, wrapperMemo: new Map(), hoMemo: new Map(), activeRecords: [], waived: [], explain: [],
    seenKeys: new Set(), seenLoopIds: new Set(), nextLoopId: 0, steps: 0,
  };
  for (const st of topStmts) walkAst(ctx, st, rootScope, [], '<module>', null, topStmts, false, false, 0);
  if (ctx.steps > MAX_WALK_STEPS) {
    ctx.explain.push(`subprocess-loop: ${file} walk truncated at step budget (${MAX_WALK_STEPS})`);
  }

  const flaggedFns = new Set<AstNode>();
  for (const rec of ctx.activeRecords) {
    if (rec.enclosingFn) flaggedFns.add(rec.enclosingFn);
  }
  // Suppress transitive outer-caller re-reports when an inner helper's loop is already flagged,
  // and deduplicate repeat warnings for the exact same (enclosingSymbol, subprocess_callee) within one function.
  const seenFnCallee = new Set<string>();
  const findings: SubprocessLoopFinding[] = [];
  for (const rec of ctx.activeRecords) {
    if (rec.wrapperFns.some(fn => fn !== rec.enclosingFn && flaggedFns.has(fn))) continue;
    const fnKey = `${rec.finding.symbol}::${rec.finding.subprocess_callee}`;
    if (seenFnCallee.has(fnKey)) continue;
    seenFnCallee.add(fnKey);
    findings.push(rec.finding);
  }

  findings.sort((a, b) => a.line - b.line || (a.column ?? 0) - (b.column ?? 0));
  ctx.waived.sort((a, b) => a.line - b.line || (a.column ?? 0) - (b.column ?? 0));
  return { findings, waived: ctx.waived, explain: ctx.explain };
}

/**
 * Scan a unified diff for subprocess-per-item loops using a read-only file reader.
 * Zero LLM calls, deterministic bounded linear AST scan, strictly advisory severity 'warn'.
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
    if (!isSafeRepoRelativePath(rawKey)) continue;
    const file = normPath(rawKey);
    const oldFile = entry.oldPath && isSafeRepoRelativePath(entry.oldPath) ? normPath(entry.oldPath) : '';
    const entered = !!oldFile && (isSubprocessLoopExcludedPath(oldFile) || (allow.length > 0 && matchesAny(allow, oldFile)));
    if (entry.binary || (!entered && entry.addedLines.size === 0) || isSubprocessLoopExcludedPath(file)) continue;
    if (allow.length > 0 && matchesAny(allow, file)) continue;
    if (!JS_EXT_RE.test(file) && !isExtensionlessScriptCandidate(file)) continue;
    const source = readFile(file) ?? readFile(`./${file}`);
    if (typeof source !== 'string' || !isSubprocessLoopScannableFile(file, source)) continue;
    filesScanned++;
    const res = scanSubprocessLoopsInFile({ file, source, addedLines: entered ? null : entry.addedLines });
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

function validateInputShape(input: unknown): 'replay' | 'diff-guard' {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('Invalid subprocess-loop input: expected a non-null object');
  }
  const obj = input as Record<string, unknown>;
  if ('unified_diff' in obj || 'files' in obj) {
    if (typeof obj.unified_diff !== 'string' || !Array.isArray(obj.files)) {
      throw new TypeError('Invalid ReplayEvalRequest: unified_diff must be a string and files must be an array');
    }
    for (const f of obj.files) {
      if (!f || typeof f !== 'object' || typeof (f as ReplayEvalFile).path !== 'string') {
        throw new TypeError('Invalid ReplayEvalRequest: every files entry must be an object with a string path');
      }
      const st = (f as ReplayEvalFile).status;
      if (st !== 'A' && st !== 'M' && st !== 'D' && st !== 'R') {
        throw new TypeError(`Invalid ReplayEvalRequest: unsupported file status ${JSON.stringify(st)}`);
      }
      if (st !== 'D' && typeof (f as ReplayEvalFile).after_content !== 'string') {
        throw new TypeError('Invalid ReplayEvalRequest: non-deleted files must include string after_content');
      }
    }
    return 'replay';
  }
  if (Array.isArray(obj.touched) && obj.diffs instanceof Map && obj.afterFiles instanceof Map) return 'diff-guard';
  throw new TypeError('Invalid subprocess-loop input: expected ReplayEvalRequest or DiffGuardInput subset');
}

/**
 * Canonical subprocess-loop-replay.v1 replay entrypoint.
 * Accepts either a ReplayEvalRequest ({ unified_diff, files, trailers? }) or a
 * DiffGuardInput subset ({ touched, diffs, afterFiles, config? }) and returns a
 * deterministic ReplayEvalResponse (llm_calls: 0, severity: 'warn', merge_veto: false).
 */
export function analyzeSubprocessLoops(input: ReplayEvalRequest | DiffGuardSubprocessInput): ReplayEvalResponse {
  const mode = validateInputShape(input);
  const t0 = performance.now();
  const findings: SubprocessLoopFinding[] = [], waived: SubprocessLoopFinding[] = [];

  if (mode === 'replay') {
    const req = input as ReplayEvalRequest;
    const diffMap = parseDiffAddedLines(req.unified_diff);
    for (const f of req.files) {
      if (f.status === 'D' || !isSafeRepoRelativePath(f.path)) continue;
      const file = normPath(f.path);
      if (!isSubprocessLoopScannableFile(file, f.after_content) || isSubprocessLoopExcludedPath(file)) continue;
      const entered = f.status === 'R' && !!f.renamed_from && isSubprocessLoopExcludedPath(f.renamed_from);
      const addedLines: ReadonlySet<number> | null = (f.status === 'A' || entered) ? null : (diffMap.get(file)?.addedLines ?? new Set<number>());
      if (addedLines && addedLines.size === 0) continue;
      const res = scanSubprocessLoopsInFile({ file, source: f.after_content, addedLines });
      findings.push(...res.findings);
      waived.push(...res.waived);
    }
  } else {
    const dg = input as DiffGuardSubprocessInput;
    const allow = dg.config?.allow ?? [];
    for (const t of dg.touched) {
      if (t.status === 'D' || !isSafeRepoRelativePath(t.path)) continue;
      const file = normPath(t.path), oldFile = t.renamedFrom && isSafeRepoRelativePath(t.renamedFrom) ? normPath(t.renamedFrom) : '';
      if (isSubprocessLoopExcludedPath(file) || (allow.length > 0 && matchesAny(allow, file))) continue;
      const source = dg.afterFiles.get(file);
      if (typeof source !== 'string' || !isSubprocessLoopScannableFile(file, source)) continue;
      const diff: ParsedFileDiff | undefined = dg.diffs.get(file);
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
  try {
    const args = process.argv.slice(2);
    const idx = args.indexOf('--input');
    const raw = idx >= 0 && args[idx + 1] ? fs.readFileSync(args[idx + 1]!, 'utf8') : fs.readFileSync(0, 'utf8');
    const parsed = JSON.parse(raw) as ReplayEvalRequest;
    process.stdout.write(JSON.stringify(analyzeSubprocessLoops(parsed)) + '\n');
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`subprocess-loop: ${sanitizeDisplay(msg, 240)}\n`);
    process.exit(1);
  }
}
