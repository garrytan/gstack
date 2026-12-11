import * as path from 'node:path';
import type { RustResolvedUse } from './name-deps-match';
import { runGitBuffer } from './git';
import { findMatchingClose } from './name-deps-symbols';
import type { TreeEntry } from './types';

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

export function expandRustUseTree(expr: string, prefix: string[]): RustUseTarget[] {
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
): RustResolvedUse[] {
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


export interface RustFileHeritage {
  localTraitBindings: Map<string, Array<{ file: string; traitName: string }>>;
  moduleBindings: Map<string, string>;
  wildcardFiles: string[];
  reExports: Map<string, Array<{ file: string; traitName: string }>>;
  localTraits: Set<string>;
  traitSupers: Array<{ traitName: string; superRefs: string[] }>;
  traitImpls: string[];
}

export type StreamBlobsFn = (
  repoRoot: string,
  oids: readonly string[],
  maxBlobBytes: number,
  onBlob: (oid: string, text: string) => void,
  onOversized?: (oid: string, size: number) => void,
) => void;

export type StripCommentsFn = (source: string, lang: 'ts' | 'rust' | 'python') => string;
export type ExtractRustUsesFn = (cleanSource: string) => RustUseTarget[];
export type ResolveRustUseFn = (fromFile: string, target: RustUseTarget) => RustResolvedUse[];

const IDENT_START_RE = /[A-Za-z_]/;
const IDENT_CONT_RE = /[A-Za-z0-9_]/;
const MAX_REEXPORT_HOPS = 6;

function skipWs(src: string, idx: number): number {
  let i = idx;
  while (i < src.length && /\s/.test(src[i]!)) i++;
  return i;
}

function readIdent(src: string, idx: number): { word: string; end: number } | null {
  if (idx >= src.length || !IDENT_START_RE.test(src[idx]!)) return null;
  let end = idx + 1;
  while (end < src.length && IDENT_CONT_RE.test(src[end]!)) end++;
  return { word: src.slice(idx, end), end };
}

function findRustHeaderBrace(src: string, start: number): number {
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  for (let i = start; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === '<' && src[i + 1] !== '=') angle++;
    else if (ch === '>' && angle > 0 && src[i - 1] !== '=') angle--;
    else if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (angle === 0 && paren === 0 && bracket === 0) {
      if (ch === '{') return i;
      if (ch === ';') return -1;
    }
  }
  return -1;
}

function stripRustGenerics(raw: string): string {
  let out = '';
  let depth = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === '<') depth++;
    else if (ch === '>') depth = Math.max(0, depth - 1);
    else if (depth === 0) out += ch;
  }
  return out.replace(/^\s*!\s*/, '').trim();
}

function splitTopLevelPlus(raw: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === '<' || ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === '>' || ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === '+' && depth === 0) {
      parts.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(raw.slice(start));
  return parts.map((s) => s.trim()).filter(Boolean);
}

function findTopLevelFor(header: string): number {
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  let i = 0;
  while (i < header.length) {
    const ch = header[i]!;
    if (ch === '<') angle++;
    else if (ch === '>') angle = Math.max(0, angle - 1);
    else if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (angle === 0 && paren === 0 && bracket === 0 && IDENT_START_RE.test(ch)) {
      const id = readIdent(header, i)!;
      if (id.word === 'for') return i;
      if (id.word === 'where') return -1;
      i = id.end;
      continue;
    }
    i++;
  }
  return -1;
}

export function extractRustFileHeritage(
  cleanSource: string,
  filePath: string,
  extractRustUses: ExtractRustUsesFn,
  resolveRustUse: ResolveRustUseFn,
): RustFileHeritage {
  const localTraitBindings = new Map<string, Array<{ file: string; traitName: string }>>();
  const moduleBindings = new Map<string, string>();
  const wildcardFiles: string[] = [];
  const reExports = new Map<string, Array<{ file: string; traitName: string }>>();
  const localTraits = new Set<string>();
  const traitSupers: Array<{ traitName: string; superRefs: string[] }> = [];
  const traitImpls: string[] = [];

  const addBinding = (
    map: Map<string, Array<{ file: string; traitName: string }>>,
    key: string,
    val: { file: string; traitName: string },
  ) => {
    let arr = map.get(key);
    if (!arr) {
      arr = [];
      map.set(key, arr);
    }
    if (!arr.some((x) => x.file === val.file && x.traitName === val.traitName)) arr.push(val);
  };

  for (const useTarget of extractRustUses(cleanSource)) {
    for (const r of resolveRustUse(filePath, useTarget)) {
      if (r.symbol) {
        addBinding(localTraitBindings, r.symbol, { file: r.file, traitName: r.symbol });
      } else if (r.wildcard) {
        if (!wildcardFiles.includes(r.file)) wildcardFiles.push(r.file);
      } else if (useTarget.segments.length > 0) {
        moduleBindings.set(useTarget.segments[useTarget.segments.length - 1]!, r.file);
      }
    }
  }

  const aliasUseRe = /(?:^|[;{}])\s*(pub(?:\s*\([^)]*\))?\s+)?use\s+([^;{]+?)\s+as\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/gm;
  for (const m of cleanSource.matchAll(aliasUseRe)) {
    const isPub = Boolean(m[1]);
    const segs = m[2]!.trim().replace(/^::/, '').split('::').map((s) => s.trim()).filter(Boolean);
    const alias = m[3]!;
    for (const r of resolveRustUse(filePath, { segments: segs, wildcard: false })) {
      if (r.symbol) {
        addBinding(localTraitBindings, alias, { file: r.file, traitName: r.symbol });
        if (isPub) addBinding(reExports, alias, { file: r.file, traitName: r.symbol });
      }
    }
  }

  const pubUseRe = /(?:^|[;{}])\s*pub(?:\s*\([^)]*\))?\s+use\s+([^;]+);/gm;
  for (const m of cleanSource.matchAll(pubUseRe)) {
    for (const u of extractRustUses('use ' + m[1]! + ';')) {
      for (const r of resolveRustUse(filePath, u)) {
        if (r.symbol) addBinding(reExports, r.symbol, { file: r.file, traitName: r.symbol });
      }
    }
  }

  const traitRe = /(?:^|[;{}])\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:unsafe\s+)?trait\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
  for (const m of cleanSource.matchAll(traitRe)) {
    const traitName = m[1]!;
    localTraits.add(traitName);
    let pos = skipWs(cleanSource, m.index! + m[0]!.length);
    if (cleanSource[pos] === '<') {
      const close = findMatchingClose(cleanSource, pos, '<', '>');
      if (close > pos) pos = skipWs(cleanSource, close + 1);
    }
    if (cleanSource[pos] === ':') {
      const braceIdx = findRustHeaderBrace(cleanSource, pos + 1);
      if (braceIdx > pos) {
        const rawSupers = cleanSource.slice(pos + 1, braceIdx).split(/\bwhere\b/)[0]!;
        const superRefs = splitTopLevelPlus(rawSupers)
          .map(stripRustGenerics)
          .filter((s) => /^[A-Za-z_][A-Za-z0-9_:]*$/.test(s));
        if (superRefs.length > 0) traitSupers.push({ traitName, superRefs });
      }
    }
  }

  const implRe = /(?:^|[;{}])\s*(?:unsafe\s+)?impl\b/gm;
  for (const m of cleanSource.matchAll(implRe)) {
    let pos = skipWs(cleanSource, m.index! + m[0]!.length);
    if (cleanSource[pos] === '<') {
      const close = findMatchingClose(cleanSource, pos, '<', '>');
      if (close > pos) pos = skipWs(cleanSource, close + 1);
    }
    const braceIdx = findRustHeaderBrace(cleanSource, pos);
    if (braceIdx <= pos) continue;
    const header = cleanSource.slice(pos, braceIdx);
    const forIdx = findTopLevelFor(header);
    if (forIdx <= 0) continue;
    const traitRef = stripRustGenerics(header.slice(0, forIdx));
    if (/^(?:[A-Za-z_][A-Za-z0-9_]*::)*[A-Za-z_][A-Za-z0-9_]*$/.test(traitRef)) {
      traitImpls.push(traitRef);
    }
  }

  return { localTraitBindings, moduleBindings, wildcardFiles, reExports, localTraits, traitSupers, traitImpls };
}

function findRustTraitCandidates(repoRoot: string, trunkSha: string, trunkTree: ReadonlyMap<string, TreeEntry>): string[] {
  const res = runGitBuffer(repoRoot, ['grep', '-l', '-z', '-w', 'trait', trunkSha, '--', '*.rs'], { timeout: 30_000 });
  if (!res.ok || !res.stdoutBuf) return [];
  const prefix = trunkSha + ':';
  const out: string[] = [];
  for (const raw of res.stdoutBuf.toString('utf8').split('\0')) {
    if (!raw) continue;
    const rel = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
    if (trunkTree.has(rel)) out.push(rel);
  }
  return out;
}

function resolveRustTraitRef(
  fromFile: string,
  ref: string,
  rustHeritageByFile: Map<string, RustFileHeritage>,
  resolveRustUse: ResolveRustUseFn,
): string[] {
  const h = rustHeritageByFile.get(fromFile);
  if (!h) return [];
  const segs = ref.replace(/^::/, '').split('::').filter(Boolean);
  if (segs.length === 0) return [];
  const keys = new Set<string>();
  const addWithReExport = (file: string, traitName: string, depth = 0) => {
    const k = file + '\0' + traitName;
    if (keys.has(k)) return;
    keys.add(k);
    if (depth >= MAX_REEXPORT_HOPS) return;
    const fh = rustHeritageByFile.get(file);
    if (!fh) return;
    for (const re of fh.reExports.get(traitName) ?? []) addWithReExport(re.file, re.traitName, depth + 1);
  };
  if (segs.length === 1) {
    const name = segs[0]!;
    for (const b of h.localTraitBindings.get(name) ?? []) addWithReExport(b.file, b.traitName);
    if (h.localTraits.has(name)) addWithReExport(fromFile, name);
    for (const wf of h.wildcardFiles) addWithReExport(wf, name);
    return [...keys];
  }
  const head = segs[0]!;
  if (segs.length === 2 && h.moduleBindings.has(head)) {
    addWithReExport(h.moduleBindings.get(head)!, segs[1]!);
  }
  for (const r of resolveRustUse(fromFile, { segments: segs, wildcard: false })) {
    if (r.symbol) addWithReExport(r.file, r.symbol);
  }
  return [...keys];
}

export function resolveRustHeritageEdges(opts: {
  repoRoot: string;
  trunkSha?: string;
  trunkTree: ReadonlyMap<string, TreeEntry>;
  maxBlobBytes: number;
  changedRustFiles: readonly string[];
  gainedRequiredRust: ReadonlyMap<string, ReadonlySet<string>>;
  rustHeritageByFile: Map<string, RustFileHeritage>;
  streamBlobs: StreamBlobsFn;
  stripComments: StripCommentsFn;
  extractRustUses: ExtractRustUsesFn;
  resolveRustUse: ResolveRustUseFn;
  propagateClosure: (
    seeds: ReadonlyMap<string, ReadonlySet<string>>,
    reverseGraph: ReadonlyMap<string, ReadonlySet<string>>,
  ) => Map<string, Set<string>>;
  addHardFileEdge: (fromFile: string, toFile: string) => void;
}): void {
  const {
    repoRoot,
    trunkSha,
    trunkTree,
    maxBlobBytes,
    changedRustFiles,
    gainedRequiredRust,
    rustHeritageByFile,
    streamBlobs,
    stripComments,
    extractRustUses,
    resolveRustUse,
    propagateClosure,
    addHardFileEdge,
  } = opts;

  if (trunkSha) {
    const candidates = findRustTraitCandidates(repoRoot, trunkSha, trunkTree);
    const oidToPaths = new Map<string, string[]>();
    const oids: string[] = [];
    for (const f of candidates) {
      if (rustHeritageByFile.has(f)) continue;
      const entry = trunkTree.get(f);
      if (!entry || entry.type !== 'blob') continue;
      let list = oidToPaths.get(entry.oid);
      if (!list) {
        list = [];
        oidToPaths.set(entry.oid, list);
        oids.push(entry.oid);
      }
      list.push(f);
    }
    if (oids.length > 0) {
      streamBlobs(repoRoot, oids, maxBlobBytes, (oid, raw) => {
        const clean = stripComments(raw, 'rust');
        for (const f of oidToPaths.get(oid) ?? []) {
          rustHeritageByFile.set(f, extractRustFileHeritage(clean, f, extractRustUses, resolveRustUse));
        }
      });
    }
  }

  const reverseGraph = new Map<string, Set<string>>();
  for (const [file, h] of rustHeritageByFile) {
    for (const { traitName, superRefs } of h.traitSupers) {
      const derivedKey = file + '\0' + traitName;
      for (const sr of superRefs) {
        for (const baseKey of resolveRustTraitRef(file, sr, rustHeritageByFile, resolveRustUse)) {
          if (baseKey === derivedKey) continue;
          let set = reverseGraph.get(baseKey);
          if (!set) {
            set = new Set();
            reverseGraph.set(baseKey, set);
          }
          set.add(derivedKey);
        }
      }
    }
  }

  const originFiles = propagateClosure(gainedRequiredRust, reverseGraph);
  for (const implFile of changedRustFiles) {
    const h = rustHeritageByFile.get(implFile);
    if (!h) continue;
    for (const traitRef of h.traitImpls) {
      for (const baseKey of resolveRustTraitRef(implFile, traitRef, rustHeritageByFile, resolveRustUse)) {
        const origins = originFiles.get(baseKey);
        if (!origins) continue;
        for (const traitFile of origins) {
          if (traitFile !== implFile) addHardFileEdge(traitFile, implFile);
        }
      }
    }
  }
}
