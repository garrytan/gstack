/**
 * review-dead-removal — minimal deterministic fail-closed deletion guard and
 * shared anchor-head policy / narrow-recheck range verifier.
 *
 * Whole-file deletions (commit.deleted) stay fail-closed to full review without
 * altering lib/review-depth.ts. In-file removals of private non-exported helpers
 * and ordinary narrow replacement hunks stay eligible for scoped recheck, while
 * removed exports, sensitive-path deletions, and non-JS/TS pure deletions fail
 * closed to full review across both planner and verifier paths.
 */
import * as path from 'node:path';
import { runDiffScope } from './diff-scope';
import { parseRegistry } from './regen';
import { collectCommit, type Collected } from './review-collect';
import {
  classifyDiff, classifyPath, depthOfCommitInput, isGatePath, isNarrowExcludedPath,
  SCOPED_RANGE_LINES, unconsumedData, type ClassInput, type DiffBlock, type RegistryInfo,
} from './review-depth';
import { reviewExclude, type Exclusion } from './review-exclude';
import type { Manifest } from './review-pass';
import { secretPath } from './review-risk';
import { targetedClasses } from './review-targeted';
import { BIN_DIR, runScriptSync } from './script-invocation';
import { isUnavailable, matchesAny } from './ship-policy';
import { loadPolicyAt } from './ship-policy-at';
import { readersPolicy } from './ship-policy-readers';
import { reviewPolicy } from './ship-policy-review';
import { spawnSync } from './spawn-sync';

const SHA40_RE = /^[0-9a-f]{40}$/i;
const JS_TS_PATH_RE = /\.(?:[cm]?[jt]sx?)$/i;
const SENSITIVE_PATH_TOKENS = new Set(['auth', 'security', 'secret', 'secrets', 'money', 'data', 'gate']);
const IDENT_SRC = '[$A-Za-z_][$A-Za-z0-9_]*';
const IDENT_LEAD_RE = new RegExp(`^(${IDENT_SRC})`);
const EXPORT_DECL_RE = new RegExp(
  `^export\\s+(?:declare\\s+)?(?:async\\s+)?(?:abstract\\s+)?(function\\s*\\*?|const\\s+enum|const|let|var|class|type|interface|enum|namespace|module)\\s+([\\s\\S]+)$`,
);
const EXPORT_STAR_RE = new RegExp(
  `^export\\s+(type\\s+)?\\*\\s*(?:as\\s+(${IDENT_SRC})\\s+)?from\\s+['"]([^'"]+)['"]`,
);
const EXPORT_SPEC_RE = new RegExp(
  `^(type\\s+)?(${IDENT_SRC})(?:\\s+as\\s+(${IDENT_SRC}|['"][^'"]+['"]))?$`,
);
const CJS_PROP_RE = new RegExp(
  `^(?:module\\s*\\.\\s*)?exports\\s*(?:\\.\\s*(${IDENT_SRC})|\\[\\s*(['"])([^'"]+)\\2\\s*\\])\\s*=`,
);
const CJS_OPAQUE_RE = /^module\s*\.\s*exports\b|^exports\s*\[|^Object\.(?:assign|definePropert(?:y|ies))\s*\(\s*(?:module\s*\.\s*)?exports\b/;
const SHELL_EXPORT_RE = /^export\s+(?:-[A-Za-z]+\s+)*[A-Za-z_][A-Za-z0-9_]*=/;

export interface ScopedDeletionGuardInput {
  paths: readonly string[];
  deleted?: readonly string[];
  added?: Record<string, readonly string[]>;
  removed?: Record<string, readonly string[]>;
  blocks?: Record<string, readonly DiffBlock[]>;
  beforeText?: Record<string, string>;
  afterText?: Record<string, string>;
  root?: string | readonly string[];
  excluded?: ReadonlySet<string>;
  riskPaths?: readonly string[];
}

export interface ScopedDeletionGuardResult {
  allowScoped: boolean;
  reasons: string[];
}

export interface AnchorRangePolicyInput {
  root: string;
  policyRef: string;
  ref: string;
  rangeBase: string;
  rangeHead: string;
  commit: Pick<Collected, 'perPath' | 'added' | 'removed' | 'executables' | 'root'>;
  gateTaggedPaths?: ReadonlySet<string> | null;
  context: string;
  vendoredFetch?: boolean;
  builtExec?: boolean;
}

export interface AnchorRangePolicy {
  ok: boolean;
  riskPaths: string[];
  excluded: Set<string>;
  exclusion: Exclusion;
  declaresExclude: boolean;
  reason?: string;
}

export interface NarrowRecheckRangeInput {
  root: string;
  policyRef: string;
  ref: string;
  rangeBase: string;
  rangeHead: string;
  commit: Collected;
  registry: RegistryInfo;
  scope: Record<string, string>;
  gateTagged: number | null;
  gateTaggedPaths?: ReadonlySet<string> | null;
  priorPaths: ReadonlySet<string> | null;
  wholeExcluded?: ReadonlySet<string> | null;
  priorExcluded?: ReadonlySet<string> | null;
  wholeClassInput?: ClassInput | null;
  stamps?: ReadonlySet<string>;
  vendoredFetch?: boolean;
  builtExec?: boolean;
  context?: string;
}

export interface NarrowRecheckRangeResult {
  allowScoped: boolean;
  reasons: string[];
  riskPaths: string[];
  excluded: string[];
  rangeRuntimeLines: number | null;
  deletionGuard: ScopedDeletionGuardResult;
}

export interface NarrowRecheckManifestInput {
  workdir: string;
  head: string;
  base: string;
  manifest: Manifest;
  builtExec?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface NarrowRecheckManifestResult {
  ok: boolean;
  reasons: string[];
  policyRef: string | null;
  riskPaths: string[];
  excluded: string[];
  rangeRuntimeLines: number | null;
  deletionGuard: ScopedDeletionGuardResult;
}

function gitOut(root: string, args: string[]): string | null {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return r.status === 0 ? r.stdout : null;
}

function canonicalJson(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonicalJson);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      out[k] = canonicalJson((v as Record<string, unknown>)[k]);
    }
    return out;
  }
  return v;
}

/** Canonical semantic key for review-affecting policy and generated-registry state at commitRef. */
export function reviewPolicySemanticKey(root: string, commitRef: string): string | null {
  if (!commitRef || !SHA40_RE.test(commitRef)) return null;
  if (!gitOut(root, ['rev-parse', '--verify', '--quiet', `${commitRef}^{commit}`])) return null;
  const lp = loadPolicyAt(root, commitRef, commitRef);
  if (!lp || isUnavailable(lp) || lp.errors.length > 0) return null;
  const rev = reviewPolicy(lp.policy);
  const rdr = readersPolicy(lp.policy);
  const genEntry = gitOut(root, ['ls-tree', '-z', commitRef, '--', '.gstack/generated.json']);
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

export function parseGateDiffSummary(stdout: string | undefined, status: number | null): { count: number | null; paths: Set<string> | null } {
  const m = /GATE_SUMMARY: .*?tagged=\{([^}]*)\}/.exec(stdout ?? '');
  const count = status === 0 && m ? m[1]!.split(',').reduce((n, kv) => n + (Number(kv.split(':')[1]) || 0), 0) : null;
  if (count === null) return { count: null, paths: null };
  const paths = new Set(
    (stdout ?? '').split('\n').slice(1).flatMap(l => {
      try {
        const h = JSON.parse(l) as { path?: string; tags?: unknown[] };
        return h.path && h.tags?.length ? [h.path] : [];
      } catch {
        return [];
      }
    }),
  );
  return { count, paths };
}

function pathTokens(p: string): string[] {
  return p
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** True when a path belongs to sensitive deletion domains or base risk_paths. */
export function isSensitiveDeletionPath(
  p: string,
  lines: readonly string[] = [],
  riskPaths?: readonly string[],
): boolean {
  if (pathTokens(p).some(tok => SENSITIVE_PATH_TOKENS.has(tok))) return true;
  if (isGatePath(p) || secretPath(p, lines)) return true;
  if (riskPaths?.length && matchesAny(riskPaths, p)) return true;
  return false;
}

function splitTopLevel(s: string, sep: ';' | ','): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let quote = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '/' && s[i + 1] === '/') {
      parts.push(s.slice(start, i));
      return parts;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === sep && depth === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts;
}

function stripLineComments(raw: string): string {
  const t = raw.trim();
  if (!t || t.startsWith('//')) return '';
  if (t.startsWith('*') && !t.includes('*/')) return '';
  let s = t.replace(/\/\*[\s\S]*?\*\//g, ' ').trim();
  if (s.startsWith('/*')) return '';
  const closeIdx = s.indexOf('*/');
  if (closeIdx >= 0 && !s.slice(0, closeIdx).includes('/*')) s = s.slice(closeIdx + 2).trim();
  return s;
}

const REGEX_PREV_CHAR = /[([{},;:=!?&|^~+\-*%<>]$/;
const REGEX_PREV_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'yield',
  'await', 'in', 'instanceof', 'of', 'new', 'else', 'do',
]);

function skipRegexLiteral(src: string, slashIdx: number): number | null {
  if (src[slashIdx] !== '/' || src[slashIdx + 1] === '/' || src[slashIdx + 1] === '*') return null;
  let inClass = false;
  for (let i = slashIdx + 1; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === '\n' || ch === '\r') return null;
    if (ch === '\\') { i++; continue; }
    if (ch === '[') { inClass = true; continue; }
    if (ch === ']') { inClass = false; continue; }
    if (ch === '/' && !inClass) {
      let end = i + 1;
      while (end < src.length && /[a-z]/i.test(src[end]!)) end++;
      return end;
    }
  }
  return null;
}

/** Strip comments and mask regex literals to /(?:)/ so quotes/braces/commas inside regexes never desync scanners. */
function stripCommentsAndMaskRegex(src: string): string {
  let out = '';
  let i = 0;
  let quote = '';
  let prevChar = '';
  let prevWord = '';
  let curWord = '';
  const flushWord = () => { if (curWord) { prevWord = curWord; curWord = ''; } };
  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\' && next !== undefined) { out += next; i += 2; continue; }
      if (ch === quote) { quote = ''; prevChar = ch; prevWord = ''; }
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { flushWord(); quote = ch; out += ch; i++; continue; }
    if (ch === '/' && next === '/') {
      flushWord();
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      flushWord();
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === '/') {
      flushWord();
      const canRegex = !prevChar || REGEX_PREV_CHAR.test(prevChar) || REGEX_PREV_KEYWORDS.has(prevWord);
      if (canRegex) {
        const reEnd = skipRegexLiteral(src, i);
        if (reEnd !== null) {
          out += '/(?:)/';
          prevChar = ')';
          prevWord = '';
          i = reEnd;
          continue;
        }
      }
    }
    if (/[$A-Za-z0-9_]/.test(ch)) {
      curWord += ch;
      prevChar = ch;
    } else if (!/\s/.test(ch)) {
      flushWord();
      prevChar = ch;
      prevWord = '';
    } else {
      flushWord();
    }
    out += ch;
    i++;
  }
  return out;
}

function extractBraceSpecs(body: string, blockType: boolean, out: Set<string>): void {
  for (const item of splitTopLevel(body, ',').map(x => x.trim()).filter(Boolean)) {
    const im = EXPORT_SPEC_RE.exec(item);
    if (!im) { out.add(`opaque:export-spec:${item}`); continue; }
    const rawName = (im[3] ?? im[2]!).replace(/^['"]|['"]$/g, '');
    if (rawName === 'default') out.add('default');
    else out.add(`${blockType || im[1] ? 'type' : 'export'}:${rawName}`);
  }
}

function extractLineExports(rawLine: string, isJsTs: boolean, out: Set<string>): void {
  const clean = stripLineComments(rawLine);
  if (!clean) return;
  for (const rawStmt of splitTopLevel(clean, ';')) {
    const stmt = rawStmt.trim().replace(/^(?:@[$A-Za-z_][$A-Za-z0-9_.]*(?:\([^)]*\))?\s+)+/, '');
    if (!stmt) continue;
    if (/^export(?:\s|\{|[*=])/.test(stmt)) {
      if (!isJsTs && SHELL_EXPORT_RE.test(stmt)) continue;
      if (/^export\s+(?:declare\s+)?default(?:\s|$)/.test(stmt)) {
        out.add('default');
        continue;
      }
      if (/^export\s*=/.test(stmt)) {
        out.add('opaque:export=');
        continue;
      }
      if (/^export\s+(?:type\s+)?\*/.test(stmt)) {
        const sm = EXPORT_STAR_RE.exec(stmt);
        out.add(sm ? `${sm[1] ? 'type-' : ''}star:${sm[2] ?? '*'}:${sm[3]}` : `opaque:${stmt}`);
        continue;
      }
      if (/^export\s+(?:type\s+)?\{/.test(stmt)) {
        const bm = /^export\s+(type\s+)?\{([^}]*)\}/.exec(stmt);
        if (!bm) { out.add(`opaque:export-block:${stmt}`); continue; }
        extractBraceSpecs(bm[2]!, Boolean(bm[1]), out);
        continue;
      }
      const dm = EXPORT_DECL_RE.exec(stmt);
      if (dm) {
        const kw = dm[1]!.replace(/\s+/g, ' ');
        const rest = dm[2]!.trim();
        if (kw === 'const' || kw === 'let' || kw === 'var') {
          if (rest.startsWith('{') || rest.startsWith('[')) {
            out.add(`opaque:destructure:${stmt}`);
          } else {
            for (const part of splitTopLevel(rest, ',')) {
              const id = IDENT_LEAD_RE.exec(part.trim())?.[1];
              out.add(id ? `value:${id}` : `opaque:${part.trim()}`);
            }
          }
        } else {
          const id = IDENT_LEAD_RE.exec(rest)?.[1];
          const kind = kw === 'type' || kw === 'interface' ? 'type' : 'value';
          out.add(id ? `${kind}:${id}` : `opaque:${stmt}`);
        }
        continue;
      }
      if (isJsTs) out.add(`opaque:${stmt}`);
      continue;
    }
    const cjsProp = CJS_PROP_RE.exec(stmt);
    if (cjsProp) {
      out.add(`cjs:${cjsProp[1] ?? cjsProp[3]}`);
      continue;
    }
    if (CJS_OPAQUE_RE.test(stmt)) out.add(`opaque:cjs:${stmt}`);
  }
}

function readBalanced(src: string, openIdx: number, openCh: '{' | '[' | '(', closeCh: '}' | ']' | ')'): { body: string; end: number } | null {
  if (src[openIdx] !== openCh) return null;
  let depth = 0;
  let quote = '';
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i]!;
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return { body: src.slice(openIdx + 1, i), end: i + 1 };
    }
  }
  return null;
}

function extractCjsObjectMembers(body: string, out: Set<string>): void {
  for (const part of splitTopLevel(body, ',').map(x => x.trim()).filter(Boolean)) {
    if (part.startsWith('...') || part.startsWith('[')) {
      out.add(`opaque:cjs-obj:${part}`);
      continue;
    }
    const keyMatch = /^(?:(?:async|get|set)\s+)?(?:['"]([^'"]+)['"]|([$A-Za-z_][$A-Za-z0-9_]*))(?:\s*[:(,=]|$)/.exec(part);
    const key = keyMatch?.[1] ?? keyMatch?.[2];
    out.add(key ? `cjs:${key}` : `opaque:cjs-obj:${part}`);
  }
}

const CONTINUES_LINE_PREV = /[=+\-*/?:|&^!~([{]$/;
const CONTINUES_LINE_NEXT = /^(?:\?\.|\.|\?|:|&&|\|\||\?\?|[+\-*/]|(?:as|satisfies|in|instanceof)\b)/;

function scanExportVarStatement(src: string, start: number, out: Set<string>): number {
  let i = start;
  const skipWs = () => { while (i < src.length && /\s/.test(src[i]!)) i++; };
  while (i < src.length) {
    skipWs();
    const ch = src[i];
    if (!ch || ch === ';') return ch === ';' ? i + 1 : i;
    if (ch === '{' || ch === '[') {
      const bal = readBalanced(src, i, ch, ch === '{' ? '}' : ']');
      if (!bal) { out.add(`opaque:destructure-unbalanced:${start}`); return src.length; }
      out.add(`opaque:destructure:${ch}${bal.body.replace(/\s+/g, '')}`);
      i = bal.end;
    } else {
      const id = IDENT_LEAD_RE.exec(src.slice(i))?.[1];
      if (!id) { out.add(`opaque:var-decl:${start}`); return i; }
      out.add(`value:${id}`);
      i += id.length;
    }
    let depth = 0;
    let angle = 0;
    let inType = false;
    let seenEq = false;
    let quote = '';
    let lastNonWs = '';
    let lastTwo = '';
    let nextDeclarator = false;
    const recordSig = (c: string) => { lastNonWs = c; lastTwo = (lastTwo + c).slice(-2); };
    while (i < src.length) {
      const c = src[i]!;
      if (quote) {
        if (c === '\\') { i += 2; continue; }
        if (c === quote) quote = '';
        i++;
        continue;
      }
      if (c === "'" || c === '"' || c === '`') { quote = c; recordSig(c); i++; continue; }
      if (c === '(' || c === '[' || c === '{') { depth++; recordSig(c); i++; continue; }
      if (c === ')' || c === ']' || c === '}') { depth = Math.max(0, depth - 1); recordSig(c); i++; continue; }
      if (depth === 0 && inType) {
        if (c === '<') { angle++; recordSig(c); i++; continue; }
        if (c === '>' && angle > 0) { angle--; recordSig(c); i++; continue; }
      }
      if (depth === 0 && angle === 0) {
        if (c === ':' && !seenEq) { inType = true; recordSig(':'); i++; continue; }
        if (c === '=' && src[i + 1] !== '=' && src[i + 1] !== '>') { seenEq = true; inType = false; recordSig('='); i++; continue; }
        if (c === ';') return i + 1;
        if (c === ',') { i++; nextDeclarator = true; break; }
        if (c === '\n') {
          let j = i + 1;
          while (j < src.length && /\s/.test(src[j]!)) j++;
          if (src[j] === ',') { i = j + 1; nextDeclarator = true; break; }
          if (!CONTINUES_LINE_PREV.test(lastNonWs) && lastTwo !== '=>' && !CONTINUES_LINE_NEXT.test(src.slice(j))) return i + 1;
        }
      }
      if (!/\s/.test(c)) recordSig(c);
      i++;
    }
    if (!nextDeclarator) return i;
  }
  return i;
}

/** Extract top-level export lists, CommonJS object exports, and multiline exported variable declarations from full text. */
function extractFullTextExports(source: string): Set<string> {
  const out = new Set<string>();
  const clean = stripCommentsAndMaskRegex(source);
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = '';
  let atStmt = true;
  for (let i = 0; i < clean.length; ) {
    const ch = clean[i]!;
    if (quote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) quote = '';
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; atStmt = false; i++; continue; }
    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && atStmt) {
      const rest = clean.slice(i);
      const eb = /^export\s+(type\s+)?\{/.exec(rest);
      if (eb) {
        const bal = readBalanced(clean, i + eb[0].length - 1, '{', '}');
        if (!bal) { out.add(`opaque:export-block-unbalanced:${i}`); break; }
        extractBraceSpecs(bal.body, Boolean(eb[1]), out);
        i = bal.end;
        atStmt = false;
        continue;
      }
      const cjs = /^(?:module\s*\.\s*exports\s*=\s*|Object\s*\.\s*assign\s*\(\s*(?:module\s*\.\s*)?exports\s*,\s*)\{/.exec(rest);
      if (cjs) {
        const bal = readBalanced(clean, i + cjs[0].length - 1, '{', '}');
        if (!bal) { out.add(`opaque:cjs-obj-unbalanced:${i}`); break; }
        extractCjsObjectMembers(bal.body, out);
        i = bal.end;
        atStmt = false;
        continue;
      }
      const ev = /^export\s+(?:declare\s+)?(?:const|let|var)\b(?!\s+enum\b)\s*/.exec(rest);
      if (ev) {
        i = scanExportVarStatement(clean, i + ev[0].length, out);
        atStmt = true;
        continue;
      }
    }
    if (ch === '{') { braceDepth++; atStmt = false; }
    else if (ch === '}') { braceDepth = Math.max(0, braceDepth - 1); atStmt = braceDepth === 0 && parenDepth === 0 && bracketDepth === 0; }
    else if (ch === '(') { parenDepth++; atStmt = false; }
    else if (ch === ')') { parenDepth = Math.max(0, parenDepth - 1); }
    else if (ch === '[') { bracketDepth++; atStmt = false; }
    else if (ch === ']') { bracketDepth = Math.max(0, bracketDepth - 1); }
    else if (ch === ';' || ch === '\n') { if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) atStmt = true; }
    else if (!/\s/.test(ch)) { atStmt = false; }
    i++;
  }
  return out;
}

function exportPreserved(tok: string, added: ReadonlySet<string>): boolean {
  if (tok.startsWith('opaque:')) return false;
  if (added.has(tok)) return true;
  if (tok.startsWith('value:')) return added.has(`export:${tok.slice(6)}`);
  if (tok.startsWith('type:')) return added.has(`export:${tok.slice(5)}`);
  if (tok.startsWith('export:')) return added.has(`value:${tok.slice(7)}`);
  return false;
}

function isPureDeleteBlock(block: DiffBlock): boolean {
  return block.removed.some(l => l.trim().length > 0) && block.added.every(l => l.trim().length === 0);
}

function hasPureDeletionHunk(
  p: string,
  blocks: Record<string, readonly DiffBlock[]> | undefined,
  removed: Record<string, readonly string[]> | undefined,
): boolean {
  const fileBlocks = blocks?.[p];
  if (fileBlocks !== undefined) return fileBlocks.some(isPureDeleteBlock);
  return (removed?.[p] ?? []).some(l => l.trim().length > 0);
}

/** Fail-closed guard for whole-file deletes, removed exports, sensitive deletions, and non-JS/TS pure deletes. */
export function evaluateScopedDeletionGuard(input: ScopedDeletionGuardInput): ScopedDeletionGuardResult {
  const reasons: string[] = [];
  if (input.deleted?.length) {
    reasons.push(`whole_file_delete: ${input.deleted.slice(0, 3).join(', ')}`);
  }
  const deletedSet = new Set(input.deleted ?? []);
  for (const p of input.paths) {
    if (deletedSet.has(p) || input.excluded?.has(p)) continue;
    if (classifyPath(p, input.root) === 'docs') continue;
    const rem = input.removed?.[p] ?? [];
    if (!rem.length) continue;
    const add = input.added?.[p] ?? [];
    const isJsTs = JS_TS_PATH_RE.test(p);

    const removedExports = new Set<string>();
    const addedExports = new Set<string>();
    for (const line of rem) extractLineExports(line, isJsTs, removedExports);
    if (removedExports.size > 0) {
      for (const line of add) extractLineExports(line, isJsTs, addedExports);
      const missing = [...removedExports].filter(tok => !exportPreserved(tok, addedExports));
      if (missing.length) reasons.push(`removed_export: ${p} (${missing[0]})`);
    }
    if (isJsTs && input.beforeText?.[p] !== undefined && input.afterText?.[p] !== undefined) {
      const beforeBlock = extractFullTextExports(input.beforeText[p]!);
      if (beforeBlock.size > 0) {
        const afterBlock = extractFullTextExports(input.afterText[p]!);
        for (const line of add) extractLineExports(line, isJsTs, afterBlock);
        const missingBlock = [...beforeBlock].filter(tok => !afterBlock.has(tok) && !exportPreserved(tok, afterBlock));
        if (missingBlock.length) reasons.push(`removed_export: ${p} (${missingBlock[0]})`);
      }
    }

    const hasNonEmptyRemoved = rem.some(l => l.trim().length > 0);
    if (hasNonEmptyRemoved && isSensitiveDeletionPath(p, [...add, ...rem], input.riskPaths)) {
      reasons.push(`sensitive_delete: ${p}`);
    } else if (!isJsTs && hasPureDeletionHunk(p, input.blocks, input.removed)) {
      reasons.push(`non_js_ts_pure_delete: ${p}`);
    }
  }
  return { allowScoped: reasons.length === 0, reasons };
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
    root: input.root,
    baseSha: input.policyRef,
    ref: input.ref,
    mergeBase: input.rangeBase,
    head: input.rangeHead,
    perPath: input.commit.perPath,
    added: input.commit.added,
    removed: input.commit.removed,
    executables: input.commit.executables,
    classRoot: input.commit.root ?? [],
    gateTagged: input.gateTaggedPaths,
    context: input.context,
    vendoredFetch: input.vendoredFetch ?? false,
    builtExec: input.builtExec ?? false,
  });
  if (exclusion.state === 'refused' || exclusion.state === 'fallback') {
    return { ok: false, riskPaths, excluded: new Set(), exclusion, declaresExclude, reason: `exclusion_${exclusion.state}` };
  }
  const excluded = exclusion.state === 'active' ? exclusion.excluded : new Set<string>();
  return { ok: true, riskPaths, excluded, exclusion, declaresExclude };
}

function loadJsTsTexts(
  root: string,
  rangeBase: string,
  rangeHead: string,
  commit: Collected,
  classRoot: string | readonly string[],
  excluded: ReadonlySet<string>,
): { beforeText: Record<string, string>; afterText: Record<string, string>; unreadable: string[] } {
  const beforeText: Record<string, string> = {};
  const afterText: Record<string, string> = {};
  const unreadable: string[] = [];
  const deletedSet = new Set(commit.deleted);
  for (const p of commit.paths) {
    if (deletedSet.has(p) || excluded.has(p)) continue;
    if (classifyPath(p, classRoot) === 'docs' || !JS_TS_PATH_RE.test(p)) continue;
    if (!(commit.removed[p]?.length)) continue;
    const before = gitOut(root, ['show', `${rangeBase}:${p}`]);
    const after = gitOut(root, ['show', `${rangeHead}:${p}`]);
    if (before !== null && after !== null) {
      beforeText[p] = before;
      afterText[p] = after;
    } else {
      unreadable.push(p);
    }
  }
  return { beforeText, afterText, unreadable };
}

/** Shared range verifier for both planner and verifier paths using anchor-head policy and the deletion guard. */
export function verifyNarrowRecheckRange(input: NarrowRecheckRangeInput): NarrowRecheckRangeResult {
  const reasons: string[] = [];
  const anchorPolicy = loadAnchorRangePolicy({
    root: input.root,
    policyRef: input.policyRef,
    ref: input.ref,
    rangeBase: input.rangeBase,
    rangeHead: input.rangeHead,
    commit: input.commit,
    gateTaggedPaths: input.gateTaggedPaths,
    context: input.context ?? 'gstack-review-plan',
    vendoredFetch: input.vendoredFetch,
    builtExec: input.builtExec,
  });
  if (!anchorPolicy.ok) {
    const why = anchorPolicy.reason ?? 'anchor_policy_unavailable';
    return {
      allowScoped: false,
      reasons: [why],
      riskPaths: anchorPolicy.riskPaths,
      excluded: [],
      rangeRuntimeLines: null,
      deletionGuard: { allowScoped: false, reasons: [why] },
    };
  }
  const combinedExcluded = new Set<string>([
    ...anchorPolicy.excluded,
    ...(input.wholeExcluded ?? []),
    ...(input.priorExcluded ?? []),
  ]);
  const stamps = input.stamps ?? new Set<string>();
  const rangeInput: ClassInput = {
    ...input.commit,
    registry: input.registry,
    scope: input.scope,
    gateTagged: input.gateTagged,
    ...(anchorPolicy.riskPaths.length ? { riskPaths: anchorPolicy.riskPaths } : {}),
    ...(combinedExcluded.size ? { excluded: combinedExcluded } : {}),
  };
  const range = classifyDiff(rangeInput);
  if (range.errors.length) reasons.push(`range_errors: ${range.errors.map(e => e.code).join(',')}`);
  if (!input.commit.paths.length) reasons.push('empty_range');
  if (range.class === 'gate') reasons.push('range_class_gate');
  if (range.risk.length) reasons.push(`range_risk: ${range.risk.join(',')}`);
  if (input.commit.deleted.length) reasons.push('range_deleted_files');
  if (input.commit.executables.length) reasons.push('range_executables');
  const hasNarrowExcluded = input.commit.paths.some(
    p => !stamps.has(p) && (
      combinedExcluded.has(p)
      || isNarrowExcludedPath(rangeInput, p)
      || (input.wholeClassInput ? isNarrowExcludedPath(input.wholeClassInput, p) : false)
    ),
  );
  if (hasNarrowExcluded) reasons.push('narrow_excluded_path');
  const classRoot = input.commit.root ?? input.root;
  const hasNewCodePath = !input.priorPaths || input.commit.paths.some(
    p => !stamps.has(p) && !combinedExcluded.has(p) && classifyPath(p, classRoot) === 'code' && !input.priorPaths!.has(p),
  );
  if (hasNewCodePath) reasons.push('new_code_path');
  if (
    typeof range.runtimeLines !== 'number'
    || !Number.isFinite(range.runtimeLines)
    || range.runtimeLines < 0
    || range.runtimeLines > SCOPED_RANGE_LINES
  ) {
    reasons.push('runtime_lines_over_limit');
  }
  const { beforeText, afterText, unreadable } = loadJsTsTexts(input.root, input.rangeBase, input.rangeHead, input.commit, classRoot, combinedExcluded);
  if (unreadable.length) reasons.push(`unreadable_js_ts_text: ${unreadable.slice(0, 3).join(', ')}`);
  const deletionGuard = evaluateScopedDeletionGuard({
    paths: input.commit.paths,
    deleted: input.commit.deleted,
    added: input.commit.added,
    removed: input.commit.removed,
    blocks: input.commit.blocks,
    beforeText,
    afterText,
    root: classRoot,
    excluded: combinedExcluded,
    riskPaths: anchorPolicy.riskPaths,
  });
  if (!deletionGuard.allowScoped) reasons.push(...deletionGuard.reasons);
  return {
    allowScoped: reasons.length === 0,
    reasons,
    riskPaths: [...anchorPolicy.riskPaths],
    excluded: [...combinedExcluded].sort(),
    rangeRuntimeLines: range.runtimeLines,
    deletionGuard,
  };
}

function scopeMap(workdir: string, env: NodeJS.ProcessEnv, args: string[]): Record<string, string> {
  const r = runDiffScope(args, { cwd: workdir, env });
  const s: Record<string, string> = {};
  for (const l of r.stdout.split('\n')) {
    const m = /^(SCOPE_[A-Z_]+)=(.*)$/.exec(l);
    if (m) s[m[1]!] = m[2]!;
  }
  if (r.exitCode !== 0 && !s.SCOPE_ERROR) s.SCOPE_ERROR = `exit ${r.exitCode}`;
  return s;
}

function runGateSummary(workdir: string, env: NodeJS.ProcessEnv, args: string[]) {
  const g = runScriptSync(path.join(BIN_DIR, 'gstack-gate-diff'), [...args, '--format', 'summary'], {
    cwd: workdir,
    env,
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return parseGateDiffSummary(g.stdout, g.status);
}

/** Standalone verifier for a narrow_recheck manifest using the exact same anchor policy and deletion guard as the planner. */
export function verifyNarrowRecheckManifest(input: NarrowRecheckManifestInput): NarrowRecheckManifestResult {
  const env = input.env ?? process.env;
  const fail = (reason: string, policyRef: string | null = null): NarrowRecheckManifestResult => ({
    ok: false,
    reasons: [reason],
    policyRef,
    riskPaths: [],
    excluded: [],
    rangeRuntimeLines: null,
    deletionGuard: { allowScoped: false, reasons: [reason] },
  });
  const { workdir, head, base, manifest } = input;
  if (manifest.next !== 'scoped' || manifest.narrow_recheck !== true) return fail('not_narrow_recheck_manifest');
  if (!SHA40_RE.test(head)) return fail('invalid_head');
  if (typeof manifest.bound_head === 'string' && manifest.bound_head.toLowerCase() !== head.toLowerCase()) {
    return fail('bound_head_mismatch');
  }
  const rangeBase = typeof manifest.range_base === 'string' && SHA40_RE.test(manifest.range_base) ? manifest.range_base.toLowerCase() : null;
  const manifestMb = typeof manifest.merge_base === 'string' && SHA40_RE.test(manifest.merge_base) ? manifest.merge_base.toLowerCase() : null;
  if (!rangeBase || !manifestMb) return fail('missing_manifest_anchors');
  const baseName = base.replace(/^origin\//, '');
  const baseRef = gitOut(workdir, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/remotes/origin/${baseName}^{commit}`])?.trim().toLowerCase()
    || gitOut(workdir, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${baseName}^{commit}`])?.trim().toLowerCase()
    || (SHA40_RE.test(base) ? gitOut(workdir, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${base}^{commit}`])?.trim().toLowerCase() : null)
    || null;
  if (!baseRef || !SHA40_RE.test(baseRef)) return fail('base_ref_unresolvable');
  const headMb = gitOut(workdir, ['merge-base', '--end-of-options', baseRef, head])?.trim().toLowerCase() ?? null;
  const anchorMb = gitOut(workdir, ['merge-base', '--end-of-options', baseRef, rangeBase])?.trim().toLowerCase() ?? null;
  if (!headMb || !anchorMb || headMb !== manifestMb || anchorMb !== manifestMb) return fail('merge_base_mismatch');
  if (rangeBase === head.toLowerCase() || gitOut(workdir, ['merge-base', '--is-ancestor', '--end-of-options', rangeBase, head]) === null) {
    return fail('range_base_not_strict_ancestor');
  }
  let policyRef: string;
  if (typeof manifest.base_sha === 'string' && SHA40_RE.test(manifest.base_sha)) {
    policyRef = manifest.base_sha.toLowerCase();
  } else if (baseRef === manifestMb) {
    policyRef = manifestMb;
  } else {
    const anc = gitOut(workdir, ['merge-base', '--is-ancestor', '--end-of-options', manifestMb, baseRef]);
    const policyLog = anc !== null
      ? gitOut(workdir, ['log', '-n', '1', '--format=%H', `${manifestMb}..${baseRef}`, '--', '.gstack/ship-policy.json', '.gstack/generated.json'])
      : null;
    if (policyLog === null || policyLog.trim() !== '') return fail('anchor_policy_drift');
    policyRef = manifestMb;
  }
  const curPolicyKey = reviewPolicySemanticKey(workdir, baseRef);
  const anchorPolicyKey = policyRef === baseRef ? curPolicyKey : reviewPolicySemanticKey(workdir, policyRef);
  if (!curPolicyKey || !anchorPolicyKey || curPolicyKey !== anchorPolicyKey) return fail('anchor_policy_drift', policyRef);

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
    commit: wholeCommit, gateTaggedPaths: wholeGate.paths, context: 'review-exact-head-clearing', builtExec: input.builtExec,
  });
  const priorPolicy = loadAnchorRangePolicy({
    root: workdir, policyRef, ref: base, rangeBase: manifestMb, rangeHead: rangeBase,
    commit: priorCommit, gateTaggedPaths: priorGate.paths, context: 'review-exact-head-clearing', builtExec: input.builtExec,
  });
  if (!wholePolicy.ok || !priorPolicy.ok) return fail(wholePolicy.reason ?? priorPolicy.reason ?? 'anchor_policy_unavailable', policyRef);

  const wholeScope = scopeMap(workdir, env, [manifestMb, '--head', head]);
  const priorScope = scopeMap(workdir, env, [manifestMb, '--head', rangeBase]);
  const wholeClassInput: ClassInput = {
    ...wholeCommit, scope: wholeScope, gateTagged: wholeGate.count,
    ...(wholePolicy.riskPaths.length ? { riskPaths: wholePolicy.riskPaths } : {}),
    ...(wholePolicy.excluded.size ? { excluded: wholePolicy.excluded } : {}),
  };
  const wholeDepth = depthOfCommitInput(wholeClassInput);
  const priorDepth = depthOfCommitInput({
    ...priorCommit, scope: priorScope, gateTagged: priorGate.count,
    ...(priorPolicy.riskPaths.length ? { riskPaths: priorPolicy.riskPaths } : {}),
    ...(priorPolicy.excluded.size ? { excluded: priorPolicy.excluded } : {}),
  });
  const wholeTargeted = targetedClasses({
    ...wholeCommit, scope: wholeScope, gateTagged: wholeGate.count,
    ...(wholePolicy.excluded.size ? { excluded: wholePolicy.excluded } : {}),
  });
  const newlyUnexcluded = wholeCommit.paths.some(p => {
    const nowExcl = wholePolicy.excluded.has(p);
    const nowOut = wholeCommit.registry.outputs.length > 0 && matchesAny(wholeCommit.registry.outputs, p);
    return (
      (priorPolicy.excluded.has(p) && !nowExcl)
      || (priorCommit.registry.outputs.length > 0 && matchesAny(priorCommit.registry.outputs, p) && !nowOut)
      || (unconsumedData(priorCommit, p) && !unconsumedData(wholeCommit, p) && !nowExcl && !nowOut)
    );
  });
  if (
    wholeDepth.errors.length || wholeDepth.class === 'gate' || wholeDepth.risk.length || wholeDepth.depth === 'full'
    || wholeTargeted.classes.length
    || priorDepth.errors.length || priorDepth.class === 'gate' || priorDepth.risk.length || priorDepth.depth === 'full'
    || newlyUnexcluded
  ) {
    return {
      ok: false,
      reasons: ['whole_or_prior_not_non_risk'],
      policyRef,
      riskPaths: [...wholePolicy.riskPaths],
      excluded: [...wholePolicy.excluded].sort(),
      rangeRuntimeLines: null,
      deletionGuard: { allowScoped: false, reasons: ['whole_or_prior_not_non_risk'] },
    };
  }

  const rangeCommit = collectCommit(workdir, rangeBase, head);
  const rangeGate = runGateSummary(workdir, env, [rangeBase, '--head', head]);
  const rangeScope = scopeMap(workdir, env, [rangeBase, '--head', head]);
  const priorPaths = new Set((gitOut(workdir, ['diff', '--name-only', '-z', manifestMb, rangeBase]) ?? '').split('\0').filter(Boolean));
  const verified = verifyNarrowRecheckRange({
    root: workdir,
    policyRef,
    ref: base,
    rangeBase,
    rangeHead: head,
    commit: rangeCommit,
    registry: wholeCommit.registry,
    scope: rangeScope,
    gateTagged: rangeGate.count,
    gateTaggedPaths: rangeGate.paths,
    priorPaths,
    wholeExcluded: wholePolicy.excluded,
    priorExcluded: priorPolicy.excluded,
    wholeClassInput,
    builtExec: input.builtExec,
    context: 'review-exact-head-clearing',
  });
  return {
    ok: verified.allowScoped,
    reasons: verified.reasons,
    policyRef,
    riskPaths: verified.riskPaths,
    excluded: verified.excluded,
    rangeRuntimeLines: verified.rangeRuntimeLines,
    deletionGuard: verified.deletionGuard,
  };
}
