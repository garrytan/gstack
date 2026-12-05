import * as path from 'node:path';
import { runGitBuffer } from './git';
import type { GitDiffEntry, SliceUnit, TreeEntry } from './types';

const DEFAULT_MAX_BLOB_BYTES = 512 * 1024;
const BATCH_CHUNK_SIZE = 256;
const MAX_BATCH_PAYLOAD_BYTES = 24 * 1024 * 1024;
const NUL_SCAN_BYTES = 8000;
const TS_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
const TS_JS_EXT_RE = /\.(?:[cm]?[tj]s|[tj]sx)$/i;
const RUST_EXT_RE = /\.rs$/i;
const TS_RESOLVE_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

function isZeroOid(oid: string): boolean {
  return !oid || /^0+$/.test(oid);
}

export function readTextBlobsBounded(
  repoRoot: string,
  oids: readonly string[],
  maxBlobBytes = DEFAULT_MAX_BLOB_BYTES,
): Map<string, string> {
  const unique = [...new Set(oids.filter((o) => !isZeroOid(o)))];
  const out = new Map<string, string>();
  if (unique.length === 0) return out;

  for (let start = 0; start < unique.length; start += BATCH_CHUNK_SIZE) {
    const chunk = unique.slice(start, start + BATCH_CHUNK_SIZE);
    const checkRes = runGitBuffer(
      repoRoot,
      ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'],
      { input: chunk.join('\n') + '\n', timeout: 30_000 },
    );
    if (!checkRes.ok || !checkRes.stdoutBuf) continue;
    const subBatches: string[][] = [];
    let curBatch: string[] = [];
    let curBytes = 0;
    for (const line of checkRes.stdoutBuf.toString('utf8').split(/\r?\n/)) {
      const parts = line.trim().split(' ');
      if (parts.length < 3 || parts[1] !== 'blob') continue;
      const size = Number.parseInt(parts[2]!, 10);
      if (!Number.isFinite(size) || size < 0 || size > maxBlobBytes) continue;
      const est = size + 128;
      if (curBatch.length > 0 && curBytes + est > MAX_BATCH_PAYLOAD_BYTES) {
        subBatches.push(curBatch);
        curBatch = [];
        curBytes = 0;
      }
      curBatch.push(parts[0]!);
      curBytes += est;
    }
    if (curBatch.length > 0) subBatches.push(curBatch);

    for (const sub of subBatches) {
      const batchRes = runGitBuffer(repoRoot, ['cat-file', '--batch'], {
        input: sub.join('\n') + '\n',
        timeout: 60_000,
      });
      if (!batchRes.ok || !batchRes.stdoutBuf) continue;
      const buf = batchRes.stdoutBuf;
      let offset = 0;
      while (offset < buf.length) {
        const nl = buf.indexOf(10, offset);
        if (nl < 0) break;
        const hdr = buf.subarray(offset, nl).toString('utf8');
        offset = nl + 1;
        const parts = hdr.split(' ');
        if (parts.length < 3 || parts[1] !== 'blob') break;
        const oid = parts[0]!;
        const size = Number.parseInt(parts[2]!, 10);
        if (!Number.isFinite(size) || size < 0 || offset + size > buf.length) break;
        const body = buf.subarray(offset, offset + size);
        offset += size + 1;
        const scan = body.subarray(0, Math.min(body.length, NUL_SCAN_BYTES));
        if (!scan.includes(0)) out.set(oid, body.toString('utf8'));
      }
    }
  }
  return out;
}

export function stripCodeComments(source: string, lang: 'ts' | 'rust' | 'python'): string {
  const out: string[] = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (lang === 'python') {
      if (ch === '#') {
        while (i < n && source[i] !== '\n') i++;
        continue;
      }
      if ((ch === '"' || ch === "'") && source[i + 1] === ch && source[i + 2] === ch) {
        const quote = ch + ch + ch;
        out.push(quote);
        i += 3;
        while (i < n) {
          if (source[i] === '\\' && i + 1 < n) {
            out.push(source[i]!, source[i + 1]!);
            i += 2;
          } else if (source.slice(i, i + 3) === quote) {
            out.push(quote);
            i += 3;
            break;
          } else {
            out.push(source[i]!);
            i++;
          }
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        out.push(ch);
        i++;
        while (i < n && source[i] !== '\n') {
          if (source[i] === '\\' && i + 1 < n) {
            out.push(source[i]!, source[i + 1]!);
            i += 2;
          } else if (source[i] === ch) {
            out.push(ch);
            i++;
            break;
          } else {
            out.push(source[i]!);
            i++;
          }
        }
        continue;
      }
      out.push(ch);
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < n && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out.push('\n');
        i++;
      }
      i = Math.min(n, i + 2);
      continue;
    }
    if (ch === '"' || (lang === 'ts' && (ch === "'" || ch === '`'))) {
      out.push(ch);
      i++;
      while (i < n) {
        if (source[i] === '\\' && i + 1 < n) {
          out.push(source[i]!, source[i + 1]!);
          i += 2;
        } else if (source[i] === ch) {
          out.push(ch);
          i++;
          break;
        } else {
          out.push(source[i]!);
          i++;
        }
      }
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join('');
}

export function resolveTsSpecifier(
  fromFile: string,
  specifier: string,
  treePaths: ReadonlySet<string>,
): string | null {
  const cleanSpec = specifier.split(/[?#]/)[0]!.trim();
  if (!cleanSpec) return null;
  const bases: string[] = [];
  if (cleanSpec.startsWith('./') || cleanSpec.startsWith('../')) {
    const dir = path.posix.dirname(fromFile.replace(/\\/g, '/'));
    const joined = path.posix.normalize(dir === '.' ? cleanSpec : `${dir}/${cleanSpec}`);
    if (!joined.startsWith('../') && joined !== '..') bases.push(joined.replace(/^\.\//, ''));
  } else if (cleanSpec.startsWith('@/') || cleanSpec.startsWith('~/')) {
    const rest = cleanSpec.slice(2);
    bases.push(rest, `src/${rest}`);
  } else if (/^(?:src|lib|packages|apps)\//.test(cleanSpec)) {
    bases.push(cleanSpec);
  } else {
    return null;
  }

  for (const base of bases) {
    if (treePaths.has(base)) return base;
    if (/\.(?:[cm]?js|jsx)$/i.test(base)) {
      const stem = base.replace(/\.(?:[cm]?js|jsx)$/i, '');
      for (const ext of TS_RESOLVE_EXTS) {
        if (treePaths.has(stem + ext)) return stem + ext;
      }
    }
    for (const ext of TS_RESOLVE_EXTS) {
      if (treePaths.has(base + ext)) return base + ext;
    }
    for (const ext of TS_RESOLVE_EXTS) {
      if (treePaths.has(`${base}/index${ext}`)) return `${base}/index${ext}`;
    }
  }
  return null;
}

export interface RustCrateRoot {
  prefix: string;
  srcDir: string;
  crateName: string;
}

export function findRustCrateRoots(treePaths: ReadonlySet<string>): RustCrateRoot[] {
  const seen = new Set<string>();
  const roots: RustCrateRoot[] = [];
  for (const p of treePaths) {
    const m = /^(?:(.+)\/)?src\/(?:lib|main)\.rs$/.exec(p);
    if (!m) continue;
    const prefix = m[1] ?? '';
    if (seen.has(prefix)) continue;
    seen.add(prefix);
    const srcDir = prefix ? `${prefix}/src` : 'src';
    const crateName = (prefix ? path.posix.basename(prefix) : '').replace(/-/g, '_');
    roots.push({ prefix, srcDir, crateName });
  }
  roots.sort((a, b) => b.prefix.length - a.prefix.length);
  return roots;
}

export interface RustUseTarget {
  segments: string[];
  wildcard: boolean;
  isModDecl?: boolean;
}

function splitTopLevelCommas(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === '{') depth++;
    else if (ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts.map((s) => s.trim()).filter(Boolean);
}

function expandRustUseTree(expr: string, prefix: string[]): RustUseTarget[] {
  const trimmed = expr.trim().replace(/^::/, '');
  if (!trimmed) return [];
  const braceIdx = trimmed.indexOf('{');
  if (braceIdx >= 0) {
    const closeIdx = trimmed.lastIndexOf('}');
    if (closeIdx > braceIdx) {
      const head = trimmed.slice(0, braceIdx).replace(/::\s*$/, '').trim();
      const headSegs = head ? head.split('::').map((s) => s.trim()).filter(Boolean) : [];
      const combined = [...prefix, ...headSegs];
      const inner = trimmed.slice(braceIdx + 1, closeIdx);
      const results: RustUseTarget[] = [];
      for (const item of splitTopLevelCommas(inner)) {
        results.push(...expandRustUseTree(item, combined));
      }
      return results;
    }
  }
  const withoutAlias = trimmed.split(/\s+as\s+/)[0]!.trim();
  const segs = withoutAlias.split('::').map((s) => s.trim()).filter(Boolean);
  if (segs.length === 0) return [];
  if (segs[segs.length - 1] === '*') {
    return [{ segments: [...prefix, ...segs.slice(0, -1)], wildcard: true }];
  }
  if (segs.length === 1 && segs[0] === 'self') {
    return prefix.length > 0 ? [{ segments: [...prefix], wildcard: false }] : [];
  }
  return [{ segments: [...prefix, ...segs], wildcard: false }];
}

export function extractRustUsePaths(cleanSource: string): RustUseTarget[] {
  const out: RustUseTarget[] = [];
  const useRe = /(?:^|[;{}])\s*(?:pub(?:\s*\([^)]*\))?\s+)?use\s+([^;]+);/gm;
  for (const m of cleanSource.matchAll(useRe)) {
    out.push(...expandRustUseTree(m[1]!, []));
  }
  const modRe = /(?:^|[;{}])\s*(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/gm;
  for (const m of cleanSource.matchAll(modRe)) {
    out.push({ segments: ['self', m[1]!], wildcard: false, isModDecl: true });
  }
  return out;
}

function findMatchingCrateRoot(fromFile: string, roots: readonly RustCrateRoot[]): RustCrateRoot | null {
  for (const r of roots) {
    if (!r.prefix || fromFile.startsWith(`${r.prefix}/`) || fromFile === r.prefix) return r;
  }
  return roots[0] ?? null;
}

export function resolveRustUseTarget(
  fromFile: string,
  target: RustUseTarget,
  treePaths: ReadonlySet<string>,
  crateRoots: readonly RustCrateRoot[],
): Array<{ file: string; symbol?: string; wildcard: boolean; isModDecl?: boolean }> {
  const segs = target.segments;
  if (segs.length === 0) return [];
  const head = segs[0]!;
  const matches: Array<{ file: string; symbol?: string; wildcard: boolean; isModDecl?: boolean }> = [];
  const addIfExists = (file: string, symbol?: string) => {
    if (treePaths.has(file) && file !== fromFile) {
      matches.push({ file, symbol, wildcard: target.wildcard, isModDecl: target.isModDecl });
    }
  };

  if (target.isModDecl && segs.length === 2) {
    const modName = segs[1]!;
    const dir = path.posix.dirname(fromFile);
    const base = path.posix.basename(fromFile, '.rs');
    const selfSub = base === 'lib' || base === 'main' || base === 'mod' ? dir : `${dir}/${base}`;
    for (const baseDir of [...new Set([selfSub, dir])]) {
      addIfExists(baseDir === '.' ? `${modName}.rs` : `${baseDir}/${modName}.rs`);
      addIfExists(baseDir === '.' ? `${modName}/mod.rs` : `${baseDir}/${modName}/mod.rs`);
    }
    return matches;
  }

  let baseDir: string | null = null;
  let rest = segs.slice(1);
  if (head === 'crate') {
    const root = findMatchingCrateRoot(fromFile, crateRoots);
    baseDir = root?.srcDir ?? null;
  } else if (head === 'self') {
    const dir = path.posix.dirname(fromFile);
    const base = path.posix.basename(fromFile, '.rs');
    baseDir = base === 'lib' || base === 'main' || base === 'mod' ? dir : `${dir}/${base}`;
  } else if (head === 'super') {
    let dir = path.posix.dirname(fromFile);
    const base = path.posix.basename(fromFile, '.rs');
    let idx = 0;
    if (base !== 'lib' && base !== 'main' && base !== 'mod') {
      // One super from foo/bar.rs goes to foo (dir = foo).
      idx = 1;
    }
    while (idx < segs.length && segs[idx] === 'super') {
      dir = path.posix.dirname(dir);
      idx++;
    }
    baseDir = dir === '.' ? '' : dir;
    rest = segs.slice(idx);
    if (rest.length >= 1 && baseDir) {
      addIfExists(`${baseDir}.rs`, rest[0]);
      addIfExists(`${baseDir}/mod.rs`, rest[0]);
    }
  } else {
    if (head === 'std' || head === 'core' || head === 'alloc' || head === 'proc_macro' || head === 'test') {
      return matches;
    }
    const byName = crateRoots.find((r) => r.crateName && r.crateName === head);
    const ownRoot = findMatchingCrateRoot(fromFile, crateRoots);
    const candidates = byName
      ? [byName]
      : ownRoot && (!ownRoot.crateName || /(?:^|\/)tests\//i.test(fromFile))
        ? [ownRoot]
        : [];
    for (const root of candidates) {
      const resolved = resolveRustSegmentsUnder(root.srcDir, rest, target.wildcard, fromFile, treePaths);
      if (resolved.length > 0) {
        matches.push(...resolved);
        break;
      }
    }
    return matches;
  }

  if (baseDir !== null) {
    matches.push(...resolveRustSegmentsUnder(baseDir, rest, target.wildcard, fromFile, treePaths));
  }
  return matches;
}

function resolveRustSegmentsUnder(
  baseDir: string,
  rest: readonly string[],
  wildcard: boolean,
  fromFile: string,
  treePaths: ReadonlySet<string>,
): Array<{ file: string; symbol?: string; wildcard: boolean }> {
  const out: Array<{ file: string; symbol?: string; wildcard: boolean }> = [];
  const joinBase = (rel: string) => (baseDir ? `${baseDir}/${rel}` : rel);
  for (let len = rest.length; len >= 1; len--) {
    const modPath = rest.slice(0, len).join('/');
    const sym = len < rest.length ? rest[len] : undefined;
    const f1 = joinBase(`${modPath}.rs`);
    const f2 = joinBase(`${modPath}/mod.rs`);
    if (treePaths.has(f1) && f1 !== fromFile) {
      out.push({ file: f1, symbol: sym, wildcard: wildcard || sym === undefined });
      return out;
    }
    if (treePaths.has(f2) && f2 !== fromFile) {
      out.push({ file: f2, symbol: sym, wildcard: wildcard || sym === undefined });
      return out;
    }
  }
  if (rest.length >= 1) {
    const libFile = joinBase('lib.rs');
    if (treePaths.has(libFile) && libFile !== fromFile) {
      out.push({ file: libFile, symbol: rest[0], wildcard });
    }
  }
  return out;
}

const NEXT_TOP_DECL_RE =
  /^(?:export\b|import\b|function\b|async\s+function\b|class\b|abstract\s+class\b|interface\b|type\b|const\b|let\b|var\b|enum\b|pub\b|fn\b|struct\b|mod\b|impl\b|#\[)/;

function extractBalancedSnippet(source: string, startIdx: number, maxLen = 4000): string {
  let realStart = startIdx;
  while (realStart < source.length && /[;\s]/.test(source[realStart]!)) realStart++;
  const end = Math.min(source.length, realStart + maxLen);
  let braceDepth = 0;
  let parenDepth = 0;
  let sawBrace = false;
  let i = realStart;
  while (i < end) {
    const ch = source[i]!;
    if (ch === '{') {
      braceDepth++;
      sawBrace = true;
    } else if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      if (sawBrace && braceDepth === 0) return source.slice(realStart, i + 1).trim();
    } else if (ch === '(') {
      parenDepth++;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (ch === ';' && i > realStart && braceDepth === 0 && parenDepth === 0) {
      return source.slice(realStart, i + 1).trim();
    } else if (ch === '\n' && i > realStart && braceDepth === 0 && parenDepth === 0) {
      const rest = source.slice(i + 1, Math.min(end, i + 40));
      if (NEXT_TOP_DECL_RE.test(rest)) return source.slice(realStart, i).trim();
    }
    i++;
  }
  return source.slice(realStart, end).trim();
}

function extractTsExportMap(cleanSource: string): Map<string, string> {
  const exportsMap = new Map<string, string>();
  const add = (name: string, sig: string) => {
    const prev = exportsMap.get(name);
    exportsMap.set(name, prev ? `${prev}\n${sig}` : sig);
  };

  const declRe =
    /(?:^|[;\n])\s*export\s+(?:declare\s+)?(?:(?:async\s+)?function\*?|abstract\s+class|class|interface|type|const\s+enum|enum|namespace|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm;
  for (const m of cleanSource.matchAll(declRe)) {
    add(m[1]!, extractBalancedSnippet(cleanSource, m.index!));
  }

  const destrRe = /^\s*export\s+(?:const|let|var)\s+\{([^}]+)\}/gm;
  for (const m of cleanSource.matchAll(destrRe)) {
    const snippet = extractBalancedSnippet(cleanSource, m.index!);
    for (const part of m[1]!.split(',')) {
      const alias = part.split(':').pop()?.split('=')[0]?.trim();
      if (alias && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(alias)) add(alias, snippet);
    }
  }

  const defaultRe = /^\s*export\s+default\b/gm;
  for (const m of cleanSource.matchAll(defaultRe)) {
    add('default', extractBalancedSnippet(cleanSource, m.index!));
  }

  const namedListRe = /^\s*export\s+(?:type\s+)?\{([^}]+)\}(?:\s*from\s*['"]([^'"]+)['"])?/gm;
  for (const m of cleanSource.matchAll(namedListRe)) {
    const fromSpec = m[2];
    for (const rawItem of m[1]!.split(',')) {
      const cleaned = rawItem.replace(/^\s*type\s+/, '').trim();
      if (!cleaned) continue;
      const parts = cleaned.split(/\s+as\s+/);
      const localName = parts[0]!.trim();
      const exportedName = (parts[1] ?? localName).trim();
      if (!TS_IDENT_RE.test(exportedName)) continue;
      if (fromSpec) {
        add(exportedName, `reexport:${fromSpec}:${localName}`);
      } else {
        if (!TS_IDENT_RE.test(localName)) continue;
        const localRe = new RegExp(
          `(?:^|[;\n])\\s*(?:async\\s+function\\*?|function\\*?|abstract\\s+class|class|interface|type|const\\s+enum|enum|const|let|var)\\s+${escapeRegExp(localName)}(?![A-Za-z0-9_$])`,
        );
        const lm = localRe.exec(cleanSource);
        add(exportedName, lm ? extractBalancedSnippet(cleanSource, lm.index) : m[0]!);
      }
    }
  }

  const starAsRe = /^\s*export\s+\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+['"]([^'"]+)['"]/gm;
  for (const m of cleanSource.matchAll(starAsRe)) add(m[1]!, m[0]!);

  const cjsPropRe = /^\s*(?:module\.)?exports\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=/gm;
  for (const m of cleanSource.matchAll(cjsPropRe)) {
    add(m[1]!, extractBalancedSnippet(cleanSource, m.index!));
  }
  return exportsMap;
}

function extractRustPubItemMap(cleanSource: string): Map<string, string> {
  const items = new Map<string, string>();
  const add = (name: string, sig: string) => {
    const prev = items.get(name);
    items.set(name, prev ? `${prev}\n${sig}` : sig);
  };
  const pubRe =
    /(?:^|[;{}])\s*pub(?:\s*\([^)]*\))?\s+(?:(?:async|unsafe|const)\s+)*(?:extern\s+(?:"[^"]*"\s+)?)?(?:fn|struct|enum|trait|type|const|static|mod)\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
  for (const m of cleanSource.matchAll(pubRe)) {
    add(m[1]!, extractBalancedSnippet(cleanSource, m.index!));
  }
  const pubUseRe = /(?:^|[;{}])\s*pub(?:\s*\([^)]*\))?\s+use\s+([^;]+);/gm;
  for (const m of cleanSource.matchAll(pubUseRe)) {
    for (const t of expandRustUseTree(m[1]!, [])) {
      const leaf = t.segments[t.segments.length - 1];
      if (leaf && !t.wildcard) add(leaf, m[0]!);
    }
  }
  const macroRe = /#\[macro_export\]\s*macro_rules!\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
  for (const m of cleanSource.matchAll(macroRe)) {
    add(m[1]!, extractBalancedSnippet(cleanSource, m.index!));
  }
  return items;
}

interface TsNamedImport {
  specifier: string;
  names: string[];
  isDefault: boolean;
  isNamespace: boolean;
  namespaceAlias?: string;
}

function parseNamedClause(clause: string): string[] {
  const names: string[] = [];
  for (const raw of clause.split(',')) {
    const cleaned = raw.replace(/^\s*type\s+/, '').trim();
    if (!cleaned) continue;
    const orig = cleaned.split(/\s+as\s+/)[0]!.trim();
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(orig)) names.push(orig);
  }
  return names;
}

function extractTsNamedImports(cleanSource: string): TsNamedImport[] {
  const out: TsNamedImport[] = [];
  const importRe = /(?:^|[;\n])\s*import\s+(?:type\s+)?([^;=()]+?)\s+from\s+['"]([^'"]+)['"]/gm;
  const exportRe = /(?:^|[;\n])\s*export\s+(?:type\s+)?(\{[^;=()]*\}|\*(?:\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)?)\s+from\s+['"]([^'"]+)['"]/gm;
  for (const m of [...cleanSource.matchAll(importRe), ...cleanSource.matchAll(exportRe)]) {
    const clause = m[1]!.trim();
    const specifier = m[2]!;
    if (!clause || clause.length > 4000) continue;
    const rec: TsNamedImport = { specifier, names: [], isDefault: false, isNamespace: false };
    const braceMatch = /\{([\s\S]*?)\}/.exec(clause);
    if (braceMatch) rec.names.push(...parseNamedClause(braceMatch[1]!));
    const nsMatch = /\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(clause);
    if (nsMatch) {
      rec.isNamespace = true;
      rec.namespaceAlias = nsMatch[1]!;
    } else if (clause === '*') {
      rec.isNamespace = true;
    }
    const beforeBrace = clause.replace(/\{[\s\S]*?\}/, '').replace(/\*\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*/, '').replace(/,/g, '').trim();
    if (beforeBrace && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(beforeBrace)) {
      rec.isDefault = true;
    }
    out.push(rec);
  }

  const reqDestrRe = /(?:const|let|var)\s+\{([^}]+)\}\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/gm;
  for (const m of cleanSource.matchAll(reqDestrRe)) {
    const names: string[] = [];
    for (const part of m[1]!.split(',')) {
      const key = part.split(':')[0]?.split('=')[0]?.trim();
      if (key && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) names.push(key);
    }
    out.push({ specifier: m[2]!, names, isDefault: false, isNamespace: false });
  }
  return out;
}

function diffExportMaps(oldMap: Map<string, string>, newMap: Map<string, string>): Set<string> {
  const changed = new Set<string>();
  for (const [sym, sig] of newMap) {
    if (oldMap.get(sym) !== sig) changed.add(sym);
  }
  return changed;
}

export function extractNameLevelDiffEdges(opts: {
  repoRoot: string;
  diffEntries: readonly GitDiffEntry[];
  trunkTree: ReadonlyMap<string, TreeEntry>;
  units: ReadonlyMap<string, SliceUnit>;
}): Map<string, Set<string>> {
  const { repoRoot, diffEntries, trunkTree, units } = opts;
  const edges = new Map<string, Set<string>>();
  for (const id of units.keys()) edges.set(id, new Set());

  const fileToUnit = new Map<string, string>();
  for (const [unitId, unit] of units) {
    for (const f of unit.files) fileToUnit.set(f, unitId);
  }

  const codeEntries = diffEntries.filter(
    (e) =>
      e.status !== 'D' &&
      !e.binary &&
      !e.symlink &&
      fileToUnit.has(e.path) &&
      (TS_JS_EXT_RE.test(e.path) || RUST_EXT_RE.test(e.path)),
  );
  if (codeEntries.length < 2) return edges;

  const oids: string[] = [];
  for (const e of codeEntries) {
    oids.push(e.newOid);
    if (e.status !== 'A' && !isZeroOid(e.oldOid)) oids.push(e.oldOid);
  }
  const blobs = readTextBlobsBounded(repoRoot, oids);

  const cleanNewByFile = new Map<string, string>();
  const changedExportsByFile = new Map<string, Set<string>>();
  const newFiles = new Set<string>();

  for (const e of codeEntries) {
    const newRaw = blobs.get(e.newOid);
    if (newRaw === undefined) continue;
    const isRust = RUST_EXT_RE.test(e.path);
    const cleanNew = stripCodeComments(newRaw, isRust ? 'rust' : 'ts');
    cleanNewByFile.set(e.path, cleanNew);
    const newMap = isRust ? extractRustPubItemMap(cleanNew) : extractTsExportMap(cleanNew);
    if (e.status === 'A' || isZeroOid(e.oldOid)) {
      newFiles.add(e.path);
      changedExportsByFile.set(e.path, new Set(newMap.keys()));
    } else {
      const oldRaw = blobs.get(e.oldOid);
      if (oldRaw === undefined) {
        changedExportsByFile.set(e.path, new Set(newMap.keys()));
      } else {
        const cleanOld = stripCodeComments(oldRaw, isRust ? 'rust' : 'ts');
        const oldMap = isRust ? extractRustPubItemMap(cleanOld) : extractTsExportMap(cleanOld);
        const changed = diffExportMaps(oldMap, newMap);
        if (changed.size > 0) changedExportsByFile.set(e.path, changed);
      }
    }
  }

  const treePaths = new Set(trunkTree.keys());
  const crateRoots = findRustCrateRoots(treePaths);

  for (const e of codeEntries) {
    const clean = cleanNewByFile.get(e.path);
    if (!clean) continue;
    const fromUnit = fileToUnit.get(e.path)!;
    if (TS_JS_EXT_RE.test(e.path)) {
      for (const imp of extractTsNamedImports(clean)) {
        const target = resolveTsSpecifier(e.path, imp.specifier, treePaths);
        if (!target) continue;
        const toUnit = fileToUnit.get(target);
        if (!toUnit || toUnit === fromUnit) continue;
        const changedSyms = changedExportsByFile.get(target);
        if (!changedSyms) continue;
        let hit = imp.names.some((n) => changedSyms.has(n)) || (imp.isDefault && changedSyms.has('default'));
        if (!hit && imp.isNamespace && changedSyms.size > 0) {
          if (imp.namespaceAlias && TS_IDENT_RE.test(imp.namespaceAlias)) {
            const propRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(imp.namespaceAlias)}\\.([A-Za-z_$][A-Za-z0-9_$]*)`, 'g');
            const usedProps = [...clean.matchAll(propRe)].map((pm) => pm[1]!);
            hit = usedProps.length === 0 ? true : usedProps.some((p) => changedSyms.has(p));
          } else {
            hit = true;
          }
        }
        if (!hit && newFiles.has(target)) hit = true;
        if (hit) edges.get(fromUnit)!.add(toUnit);
      }
    } else if (RUST_EXT_RE.test(e.path)) {
      for (const useTarget of extractRustUsePaths(clean)) {
        for (const resolved of resolveRustUseTarget(e.path, useTarget, treePaths, crateRoots)) {
          const toUnit = fileToUnit.get(resolved.file);
          if (!toUnit || toUnit === fromUnit) continue;
          const changedSyms = changedExportsByFile.get(resolved.file);
          if (
            resolved.isModDecl ||
            newFiles.has(resolved.file) ||
            (changedSyms &&
              ((resolved.symbol && changedSyms.has(resolved.symbol)) || (resolved.wildcard && changedSyms.size > 0)))
          ) {
            edges.get(fromUnit)!.add(toUnit);
          }
        }
      }
    }
  }
  return edges;
}

export function tarjanScc(nodes: string[], deps: Map<string, Set<string>>): string[][] {
  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const sccs: string[][] = [];

  const strongConnect = (v: string) => {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    const neighbors = [...(deps.get(v) ?? [])].sort();
    for (const w of neighbors) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp: string[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      comp.sort();
      sccs.push(comp);
    }
  };

  for (const n of [...nodes].sort()) {
    if (!indices.has(n)) strongConnect(n);
  }
  return sccs;
}

export function topoOrderSccs(sccs: string[][], deps: Map<string, Set<string>>): string[][] {
  const nodeToScc = new Map<string, number>();
  sccs.forEach((comp, idx) => comp.forEach((n) => nodeToScc.set(n, idx)));
  const sccDeps = sccs.map(() => new Set<number>());
  const reverse = sccs.map(() => new Set<number>());
  const inDegree = sccs.map(() => 0);

  for (let i = 0; i < sccs.length; i++) {
    for (const u of sccs[i]!) {
      for (const dep of deps.get(u) ?? []) {
        const j = nodeToScc.get(dep);
        if (j !== undefined && j !== i && !sccDeps[i]!.has(j)) {
          sccDeps[i]!.add(j);
          reverse[j]!.add(i);
          inDegree[i]!++;
        }
      }
    }
  }

  const ready = sccs
    .map((_, idx) => idx)
    .filter((idx) => inDegree[idx] === 0)
    .sort((a, b) => sccs[a]![0]!.localeCompare(sccs[b]![0]!));

  const ordered: string[][] = [];
  while (ready.length > 0) {
    const cur = ready.shift()!;
    ordered.push(sccs[cur]!);
    for (const dependent of reverse[cur]!) {
      inDegree[dependent]!--;
      if (inDegree[dependent] === 0) {
        ready.push(dependent);
        ready.sort((a, b) => sccs[a]![0]!.localeCompare(sccs[b]![0]!));
      }
    }
  }
  return ordered;
}

