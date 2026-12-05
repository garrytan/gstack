import { runGitBuffer } from './git';
import {
  extractRustFileHeritage,
  resolveRustHeritageEdges,
  type ExtractRustUsesFn,
  type ResolveRustUseFn,
  type RustFileHeritage,
  type StreamBlobsFn,
  type StripCommentsFn,
} from './heritage-rust';
import { resolveTsInheritedMemberCallerEdges } from './heritage-members';
import { extractTsNamedImports, type TsNamedImport } from './name-deps-match';
import { findMatchingClose, skipQuoted, splitParamList, type ChangedSymbolInfo } from './name-deps-symbols';
import type { TreeEntry } from './types';

export { extractRustFileHeritage, type RustFileHeritage };

export interface TsHeritageDecl {
  declName: string;
  isDefault: boolean;
  kind: 'interface' | 'abstract_class' | 'class' | 'type';
  extendsRefs: string[];
  implementsRefs: string[];
}

export interface TsFileHeritage {
  localBindings: Map<string, { file: string; exported: string }>;
  namespaceAliases: Map<string, string>;
  reExports: Map<string, { file: string; exported: string }>;
  starReExports: string[];
  localExportAliases: Map<string, string>;
  localDecls: Set<string>;
  declarations: TsHeritageDecl[];
}

export type ResolveTsFn = (fromFile: string, specifier: string, treePaths: ReadonlySet<string>) => string | null;

const IDENT_START_RE = /[A-Za-z_$]/;
const IDENT_CONT_RE = /[A-Za-z0-9_$]/;
const MAX_REEXPORT_HOPS = 6;
const TYPE_RHS_MAX_SCAN = 2000;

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

function extractLeadingTypeRef(rawItem: string): string | null {
  const s = rawItem.trim();
  const first = readIdent(s, 0);
  if (!first) return null;
  let pos = skipWs(s, first.end);
  if (s[pos] === '.') {
    pos = skipWs(s, pos + 1);
    const second = readIdent(s, pos);
    if (second) {
      const after = skipWs(s, second.end);
      if (after >= s.length || s[after] === '<' || s[after] === ',' || s[after] === '{') {
        return first.word + '.' + second.word;
      }
    }
    return null;
  }
  if (pos >= s.length || s[pos] === '<' || s[pos] === ',' || s[pos] === '{') return first.word;
  return null;
}

function parseTsHeritageHeader(header: string): { extendsRefs: string[]; implementsRefs: string[] } {
  const extendsRefs: string[] = [];
  const implementsRefs: string[] = [];
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let extStart = -1;
  let extEnd = -1;
  let implStart = -1;
  let i = 0;
  while (i < header.length) {
    const ch = header[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipQuoted(header, i, header.length);
      continue;
    }
    if (ch === '<' && header[i + 1] !== '=') angle++;
    else if (ch === '>' && angle > 0 && header[i - 1] !== '=') angle--;
    else if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === '{') brace++;
    else if (ch === '}') brace = Math.max(0, brace - 1);
    else if (angle === 0 && paren === 0 && bracket === 0 && brace === 0 && IDENT_START_RE.test(ch)) {
      const id = readIdent(header, i)!;
      if (id.word === 'extends' && extStart < 0 && implStart < 0) extStart = id.end;
      else if (id.word === 'implements' && implStart < 0) {
        if (extStart >= 0 && extEnd < 0) extEnd = i;
        implStart = id.end;
      }
      i = id.end;
      continue;
    }
    i++;
  }
  if (extStart >= 0) {
    const seg = header.slice(extStart, extEnd >= 0 ? extEnd : header.length);
    for (const part of splitParamList(seg)) {
      const ref = extractLeadingTypeRef(part);
      if (ref) extendsRefs.push(ref);
    }
  }
  if (implStart >= 0) {
    for (const part of splitParamList(header.slice(implStart))) {
      const ref = extractLeadingTypeRef(part);
      if (ref) implementsRefs.push(ref);
    }
  }
  return { extendsRefs, implementsRefs };
}

function findHeaderBrace(src: string, start: number): number {
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  let i = start;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipQuoted(src, i, src.length);
      continue;
    }
    if (ch === '<' && src[i + 1] !== '=') angle++;
    else if (ch === '>' && angle > 0 && src[i - 1] !== '=') angle--;
    else if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (angle === 0 && paren === 0 && bracket === 0) {
      if (ch === '{') return i;
      if (ch === ';' || ch === ')') return -1;
    }
    i++;
  }
  return -1;
}

const DECL_START_KEYWORDS = new Set([
  'export', 'import', 'interface', 'class', 'abstract', 'type', 'const', 'let', 'function',
]);

function parseTypeAliasRefs(src: string, eqPos: number): string[] {
  const endLimit = Math.min(src.length, eqPos + 1 + TYPE_RHS_MAX_SCAN);
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let angle = 0;
  const parts: string[] = [];
  let partStart = eqPos + 1;
  let i = eqPos + 1;
  while (i < endLimit) {
    const ch = src[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipQuoted(src, i, endLimit);
      continue;
    }
    if (ch === '{') brace++;
    else if (ch === '}') brace = Math.max(0, brace - 1);
    else if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === '<' && src[i + 1] !== '=') angle++;
    else if (ch === '>' && angle > 0 && src[i - 1] !== '=') angle--;
    else if (brace === 0 && paren === 0 && bracket === 0 && angle === 0) {
      if (ch === '|') return [];
      if (ch === '&') {
        parts.push(src.slice(partStart, i));
        partStart = i + 1;
      } else if (ch === ';') {
        break;
      } else if (ch === '\n') {
        const nextId = readIdent(src, skipWs(src, i + 1));
        if (nextId && DECL_START_KEYWORDS.has(nextId.word)) break;
      }
    }
    i++;
  }
  parts.push(src.slice(partStart, i));
  const refs: string[] = [];
  for (const p of parts) {
    const trimmed = p.trim();
    if (!trimmed || trimmed.startsWith('{') || trimmed.startsWith('(')) continue;
    const ref = extractLeadingTypeRef(trimmed);
    if (ref) refs.push(ref);
  }
  return refs;
}

function scanTsHeritageDecls(cleanSource: string): { localDecls: Set<string>; declarations: TsHeritageDecl[] } {
  const localDecls = new Set<string>();
  const declarations: TsHeritageDecl[] = [];
  const n = cleanSource.length;
  let i = 0;
  let prevNonWs = '';
  let sawAbstract = false;
  let sawDefault = false;
  let atDeclBoundary = true;

  while (i < n) {
    const ch = cleanSource[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipQuoted(cleanSource, i, n);
      prevNonWs = ch;
      sawAbstract = false;
      sawDefault = false;
      atDeclBoundary = false;
      continue;
    }
    if (/\s/.test(ch)) {
      if (ch === '\n') atDeclBoundary = true;
      i++;
      continue;
    }
    if (IDENT_START_RE.test(ch)) {
      const id = readIdent(cleanSource, i)!;
      const word = id.word;
      if (prevNonWs !== '.') {
        if (word === 'export' || word === 'declare') {
          if (word === 'export') {
            sawAbstract = false;
            sawDefault = false;
          }
          prevNonWs = word[word.length - 1]!;
          i = id.end;
          continue;
        }
        if (word === 'abstract') {
          sawAbstract = true;
          prevNonWs = 't';
          i = id.end;
          continue;
        }
        if (word === 'default') {
          sawDefault = true;
          prevNonWs = 't';
          i = id.end;
          continue;
        }
        if (word === 'interface' || word === 'class') {
          const isAbstract = word === 'class' && sawAbstract;
          const isDefault = sawDefault;
          let pos = skipWs(cleanSource, id.end);
          const maybeName = readIdent(cleanSource, pos);
          let declName = '';
          if (maybeName && maybeName.word !== 'extends' && maybeName.word !== 'implements') {
            declName = maybeName.word;
            localDecls.add(declName);
            pos = skipWs(cleanSource, maybeName.end);
          } else if (isDefault) {
            declName = 'default';
          }
          if (cleanSource[pos] === '<') {
            const close = findMatchingClose(cleanSource, pos, '<', '>');
            if (close > pos) pos = skipWs(cleanSource, close + 1);
          }
          const braceIdx = findHeaderBrace(cleanSource, pos);
          if (braceIdx > pos) {
            const { extendsRefs, implementsRefs } = parseTsHeritageHeader(cleanSource.slice(pos, braceIdx));
            if (extendsRefs.length > 0 || implementsRefs.length > 0) {
              declarations.push({
                declName,
                isDefault,
                kind: word === 'interface' ? 'interface' : isAbstract ? 'abstract_class' : 'class',
                extendsRefs,
                implementsRefs,
              });
            }
          }
          sawAbstract = false;
          sawDefault = false;
          atDeclBoundary = false;
          prevNonWs = word[word.length - 1]!;
          i = id.end;
          continue;
        }
        if (word === 'type' && atDeclBoundary) {
          let pos = skipWs(cleanSource, id.end);
          const nameId = readIdent(cleanSource, pos);
          if (nameId) {
            pos = skipWs(cleanSource, nameId.end);
            if (cleanSource[pos] === '<') {
              const close = findMatchingClose(cleanSource, pos, '<', '>');
              if (close > pos) pos = skipWs(cleanSource, close + 1);
            }
            if (cleanSource[pos] === '=') {
              localDecls.add(nameId.word);
              const refs = parseTypeAliasRefs(cleanSource, pos);
              if (refs.length > 0) {
                declarations.push({
                  declName: nameId.word,
                  isDefault: sawDefault,
                  kind: 'type',
                  extendsRefs: refs,
                  implementsRefs: [],
                });
              }
            }
          }
        }
      }
      sawAbstract = false;
      sawDefault = false;
      atDeclBoundary = false;
      prevNonWs = word[word.length - 1]!;
      i = id.end;
      continue;
    }
    sawAbstract = false;
    sawDefault = false;
    atDeclBoundary = ch === ';' || ch === '}' || ch === '{';
    prevNonWs = ch;
    i++;
  }
  return { localDecls, declarations };
}

export function extractTsFileHeritage(
  cleanSource: string,
  filePath: string,
  treePaths: ReadonlySet<string>,
  resolveTs: ResolveTsFn,
): TsFileHeritage {
  const localBindings = new Map<string, { file: string; exported: string }>();
  const namespaceAliases = new Map<string, string>();
  const reExports = new Map<string, { file: string; exported: string }>();
  const starReExports: string[] = [];
  const localExportAliases = new Map<string, string>();

  for (const imp of extractTsNamedImports(cleanSource)) {
    const target = imp.isInline ? null : resolveTs(filePath, imp.specifier, treePaths);
    if (!target) continue;
    if (imp.isReExport) {
      for (const b of imp.bindings) reExports.set(b.localName, { file: target, exported: b.imported });
      if (imp.isNamespace && !imp.namespaceAlias) starReExports.push(target);
    } else {
      for (const b of imp.bindings) localBindings.set(b.localName, { file: target, exported: b.imported });
      if (imp.isDefault && imp.defaultLocal) localBindings.set(imp.defaultLocal, { file: target, exported: 'default' });
      if (imp.isNamespace && imp.namespaceAlias) namespaceAliases.set(imp.namespaceAlias, target);
    }
  }

  const localReExportRe = /(?:^|[;}\n])\s*export\s+(?:type\s+)?\{([^}]+)\}(?!\s*from\b)/gm;
  for (const m of cleanSource.matchAll(localReExportRe)) {
    for (const rawItem of m[1]!.split(',')) {
      const cleaned = rawItem.replace(/^\s*type\s+/, '').trim();
      if (!cleaned) continue;
      const parts = cleaned.split(/\s+as\s+/);
      const local = parts[0]!.trim();
      const exported = (parts[1] ?? local).trim();
      if (local && exported && local !== exported) localExportAliases.set(exported, local);
    }
  }
  const defAliasRe = /(?:^|[;}\n])\s*export\s+default\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:;|$)/gm;
  for (const m of cleanSource.matchAll(defAliasRe)) localExportAliases.set('default', m[1]!);

  const { localDecls, declarations } = scanTsHeritageDecls(cleanSource);
  return { localBindings, namespaceAliases, reExports, starReExports, localExportAliases, localDecls, declarations };
}

function findTsHeritageCandidates(repoRoot: string, trunkSha: string, trunkTree: ReadonlyMap<string, TreeEntry>): string[] {
  const res = runGitBuffer(
    repoRoot,
    ['grep', '-l', '-z', '-w', '-E', 'extends|implements', trunkSha, '--', '*.ts', '*.tsx', '*.mts', '*.cts'],
    { timeout: 30_000 },
  );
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

function loadMissingTsHeritage(
  files: readonly string[],
  repoRoot: string,
  trunkTree: ReadonlyMap<string, TreeEntry>,
  treePaths: ReadonlySet<string>,
  maxBlobBytes: number,
  tsHeritageByFile: Map<string, TsFileHeritage>,
  streamBlobs: StreamBlobsFn,
  stripComments: StripCommentsFn,
  resolveTs: ResolveTsFn,
): void {
  const oidToPaths = new Map<string, string[]>();
  const oids: string[] = [];
  for (const f of files) {
    if (tsHeritageByFile.has(f)) continue;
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
  if (oids.length === 0) return;
  streamBlobs(repoRoot, oids, maxBlobBytes, (oid, raw) => {
    const clean = stripComments(raw, 'ts');
    for (const f of oidToPaths.get(oid) ?? []) {
      tsHeritageByFile.set(f, extractTsFileHeritage(clean, f, treePaths, resolveTs));
    }
  });
}

function resolveTsTargetWithBarrels(
  startFile: string,
  startExport: string,
  tsHeritageByFile: Map<string, TsFileHeritage>,
  loadFiles: (files: readonly string[]) => void,
): string[] {
  const results = new Set<string>();
  const visited = new Set<string>();
  let frontier: Array<{ file: string; name: string }> = [{ file: startFile, name: startExport }];

  for (let hop = 0; hop <= MAX_REEXPORT_HOPS && frontier.length > 0; hop++) {
    const toLoad = frontier.filter((item) => !tsHeritageByFile.has(item.file)).map((item) => item.file);
    if (toLoad.length > 0) loadFiles(toLoad);

    const nextFrontier: Array<{ file: string; name: string }> = [];
    for (const { file, name } of frontier) {
      const key = file + '\0' + name;
      if (visited.has(key)) continue;
      visited.add(key);
      results.add(key);
      const h = tsHeritageByFile.get(file);
      if (!h) continue;
      const localAlias = h.localExportAliases.get(name);
      if (localAlias) {
        results.add(file + '\0' + localAlias);
        const aliasedBinding = h.localBindings.get(localAlias);
        if (aliasedBinding) nextFrontier.push({ file: aliasedBinding.file, name: aliasedBinding.exported });
      }
      const reExp = h.reExports.get(name);
      if (reExp) {
        nextFrontier.push({ file: reExp.file, name: reExp.exported });
      } else if (!h.localDecls.has(name) && h.starReExports.length > 0) {
        for (const starFile of h.starReExports) nextFrontier.push({ file: starFile, name });
      }
    }
    frontier = nextFrontier;
  }
  return [...results];
}

function resolveTsHeritageRef(
  fromFile: string,
  ref: string,
  tsHeritageByFile: Map<string, TsFileHeritage>,
  loadFiles: (files: readonly string[]) => void,
): string[] {
  const h = tsHeritageByFile.get(fromFile);
  if (!h) return [];
  const dot = ref.indexOf('.');
  if (dot > 0) {
    const targetFile = h.namespaceAliases.get(ref.slice(0, dot));
    return targetFile ? resolveTsTargetWithBarrels(targetFile, ref.slice(dot + 1), tsHeritageByFile, loadFiles) : [];
  }
  const binding = h.localBindings.get(ref);
  if (binding) return resolveTsTargetWithBarrels(binding.file, binding.exported, tsHeritageByFile, loadFiles);
  if (h.localDecls.has(ref)) return [fromFile + '\0' + ref];
  return [];
}

function propagateHeritageClosure(
  seeds: ReadonlyMap<string, ReadonlySet<string>>,
  reverseGraph: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, Set<string>> {
  const originFiles = new Map<string, Set<string>>();
  const queue: string[] = [];
  for (const [originFile, symNames] of seeds) {
    for (const symName of symNames) {
      const key = originFile + '\0' + symName;
      let set = originFiles.get(key);
      if (!set) {
        set = new Set();
        originFiles.set(key, set);
        queue.push(key);
      }
      set.add(originFile);
    }
  }
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const curOrigins = originFiles.get(cur)!;
    const derived = reverseGraph.get(cur);
    if (!derived) continue;
    for (const next of derived) {
      let nextOrigins = originFiles.get(next);
      if (!nextOrigins) {
        nextOrigins = new Set();
        originFiles.set(next, nextOrigins);
      }
      let grew = false;
      for (const o of curOrigins) {
        if (!nextOrigins.has(o)) {
          nextOrigins.add(o);
          grew = true;
        }
      }
      if (grew) queue.push(next);
    }
  }
  return originFiles;
}

function addReverseEdge(graph: Map<string, Set<string>>, baseKey: string, derivedKey: string): void {
  if (baseKey === derivedKey) return;
  let set = graph.get(baseKey);
  if (!set) {
    set = new Set();
    graph.set(baseKey, set);
  }
  set.add(derivedKey);
}

function hasChangedTsContainerMembers(
  changedExportsByFile: ReadonlyMap<string, Map<string, ChangedSymbolInfo>> | undefined,
  tsHeritageByFile: ReadonlyMap<string, TsFileHeritage>,
): boolean {
  if (!changedExportsByFile) return false;
  for (const [f, syms] of changedExportsByFile) {
    if (!tsHeritageByFile.has(f)) continue;
    for (const info of syms.values()) {
      if (info.kind !== 'interface' && info.kind !== 'class' && info.kind !== 'type') continue;
      if (
        info.addedMembers.size > 0 ||
        info.changedMembers.size > 0 ||
        info.unionHardMembers.size > 0 ||
        (info.optionalParamMembers?.size ?? 0) > 0
      ) {
        return true;
      }
    }
  }
  return false;
}

function resolveTsHeritageEdges(opts: {
  repoRoot: string;
  trunkSha?: string;
  trunkTree: ReadonlyMap<string, TreeEntry>;
  treePaths: ReadonlySet<string>;
  maxBlobBytes: number;
  changedTsFiles: readonly string[];
  gainedRequiredTs: ReadonlyMap<string, ReadonlySet<string>>;
  changedExportsByFile?: ReadonlyMap<string, Map<string, ChangedSymbolInfo>>;
  tsImportsByFile?: ReadonlyMap<string, TsNamedImport[]>;
  memberChains?: { byFile: ReadonlyMap<string, ReadonlySet<string>>; propTypes: ReadonlyMap<string, ReadonlySet<string>> };
  fileHardEdges?: ReadonlyMap<string, Set<string>>;
  tsHeritageByFile: Map<string, TsFileHeritage>;
  streamBlobs: StreamBlobsFn;
  stripComments: StripCommentsFn;
  resolveTs: ResolveTsFn;
  addHardFileEdge: (fromFile: string, toFile: string) => void;
}): void {
  const {
    repoRoot,
    trunkSha,
    trunkTree,
    treePaths,
    maxBlobBytes,
    changedTsFiles,
    gainedRequiredTs,
    changedExportsByFile,
    tsImportsByFile,
    fileHardEdges,
    tsHeritageByFile,
    streamBlobs,
    stripComments,
    resolveTs,
    addHardFileEdge,
  } = opts;
  const loadFiles = (files: readonly string[]) =>
    loadMissingTsHeritage(
      files,
      repoRoot,
      trunkTree,
      treePaths,
      maxBlobBytes,
      tsHeritageByFile,
      streamBlobs,
      stripComments,
      resolveTs,
    );

  if (trunkSha) loadFiles(findTsHeritageCandidates(repoRoot, trunkSha, trunkTree));
  if (tsImportsByFile) {
    const directTargets = new Set<string>();
    for (const f of changedTsFiles) {
      for (const imp of tsImportsByFile.get(f) ?? []) {
        const t = resolveTs(f, imp.specifier, treePaths);
        if (t && !tsHeritageByFile.has(t)) directTargets.add(t);
      }
    }
    if (directTargets.size > 0) loadFiles([...directTargets]);
    for (const f of changedTsFiles) {
      for (const imp of tsImportsByFile.get(f) ?? []) {
        if (imp.isReExport) continue;
        const t = resolveTs(f, imp.specifier, treePaths);
        if (!t) continue;
        for (const b of imp.bindings) resolveTsTargetWithBarrels(t, b.imported, tsHeritageByFile, loadFiles);
        if (imp.isDefault) resolveTsTargetWithBarrels(t, 'default', tsHeritageByFile, loadFiles);
      }
    }
  }

  const requiredReverseGraph = new Map<string, Set<string>>();
  const memberReverseGraph = new Map<string, Set<string>>();
  const processedFiles = new Set<string>();
  while (processedFiles.size < tsHeritageByFile.size) {
    for (const [file, h] of [...tsHeritageByFile.entries()]) {
      if (processedFiles.has(file)) continue;
      processedFiles.add(file);
      for (const [exported, local] of h.localExportAliases) {
        addReverseEdge(requiredReverseGraph, file + '\0' + exported, file + '\0' + local);
        addReverseEdge(requiredReverseGraph, file + '\0' + local, file + '\0' + exported);
        addReverseEdge(memberReverseGraph, file + '\0' + exported, file + '\0' + local);
        addReverseEdge(memberReverseGraph, file + '\0' + local, file + '\0' + exported);
      }
      for (const decl of h.declarations) {
        if (!decl.declName) continue;
        const derivedKeys = [file + '\0' + decl.declName];
        if (decl.isDefault && decl.declName !== 'default') derivedKeys.push(file + '\0default');
        const baseRefs =
          decl.kind === 'abstract_class' ? [...decl.extendsRefs, ...decl.implementsRefs] : decl.extendsRefs;
        for (const ref of baseRefs) {
          for (const baseKey of resolveTsHeritageRef(file, ref, tsHeritageByFile, loadFiles)) {
            for (const dk of derivedKeys) {
              addReverseEdge(memberReverseGraph, baseKey, dk);
              if (decl.kind !== 'class') addReverseEdge(requiredReverseGraph, baseKey, dk);
            }
          }
        }
      }
    }
  }

  if (gainedRequiredTs.size > 0) {
    const originFiles = propagateHeritageClosure(gainedRequiredTs, requiredReverseGraph);
    for (const implFile of changedTsFiles) {
      const h = tsHeritageByFile.get(implFile);
      if (!h) continue;
      for (const decl of h.declarations) {
        if (decl.kind !== 'class' && decl.kind !== 'abstract_class') continue;
        for (const ref of [...decl.implementsRefs, ...decl.extendsRefs]) {
          for (const baseKey of resolveTsHeritageRef(implFile, ref, tsHeritageByFile, loadFiles)) {
            const origins = originFiles.get(baseKey);
            if (!origins) continue;
            for (const membersFile of origins) {
              if (membersFile !== implFile) addHardFileEdge(membersFile, implFile);
            }
          }
        }
      }
    }
  }

  if (changedExportsByFile && tsImportsByFile) {
    resolveTsInheritedMemberCallerEdges({
      repoRoot,
      trunkTree,
      treePaths,
      maxBlobBytes,
      changedTsFiles,
      changedExportsByFile,
      tsImportsByFile,
      memberChains: opts.memberChains,
      tsHeritageByFile,
      memberReverseGraph,
      resolveWithBarrels: (startFile, startExport) =>
        resolveTsTargetWithBarrels(startFile, startExport, tsHeritageByFile, loadFiles),
      resolveTs,
      streamBlobs,
      stripComments,
      fileHardEdges: fileHardEdges ?? new Map(),
      addHardFileEdge,
    });
  }
}

export function extractRequiredMemberHeritageEdges(opts: {
  repoRoot: string;
  trunkSha?: string;
  trunkTree: ReadonlyMap<string, TreeEntry>;
  treePaths: ReadonlySet<string>;
  maxBlobBytes: number;
  changedTsFiles: readonly string[];
  changedRustFiles: readonly string[];
  gainedRequiredTs: ReadonlyMap<string, ReadonlySet<string>>;
  gainedRequiredRust: ReadonlyMap<string, ReadonlySet<string>>;
  changedExportsByFile?: ReadonlyMap<string, Map<string, ChangedSymbolInfo>>;
  tsImportsByFile?: ReadonlyMap<string, TsNamedImport[]>;
  memberChains?: { byFile: ReadonlyMap<string, ReadonlySet<string>>; propTypes: ReadonlyMap<string, ReadonlySet<string>> };
  fileHardEdges?: ReadonlyMap<string, Set<string>>;
  tsHeritageByFile: Map<string, TsFileHeritage>;
  rustHeritageByFile: Map<string, RustFileHeritage>;
  streamBlobs: StreamBlobsFn;
  stripComments: StripCommentsFn;
  resolveTs: ResolveTsFn;
  extractRustUses: ExtractRustUsesFn;
  resolveRustUse: ResolveRustUseFn;
  addHardFileEdge: (fromFile: string, toFile: string) => void;
}): void {
  if (
    opts.gainedRequiredTs.size > 0 ||
    hasChangedTsContainerMembers(opts.changedExportsByFile, opts.tsHeritageByFile)
  ) {
    resolveTsHeritageEdges(opts);
  }
  if (opts.gainedRequiredRust.size > 0) {
    resolveRustHeritageEdges({ ...opts, propagateClosure: propagateHeritageClosure });
  }
}
