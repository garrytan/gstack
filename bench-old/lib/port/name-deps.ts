import * as path from 'node:path';
import { runGitBuffer } from './git';
import {
  extractRequiredMemberHeritageEdges,
  extractRustFileHeritage,
  extractTsFileHeritage,
  type RustFileHeritage,
  type TsFileHeritage,
} from './heritage-deps';
import {
  expandRustUseTree,
  extractRustUsePaths,
  findRustCrateRoots,
  resolveRustUseTarget,
  type RustUseTarget,
} from './heritage-rust';
import {
  classifyRustUseEdge,
  classifyTsNamespaceImportEdge,
  classifyTsSymbolImportEdge,
  extractTsNamedImports,
  type RustResolvedUse,
  type TsNamedImport,
} from './name-deps-match';
import { collectRemovedExportEdges, recordMemberChains, summarizeBaseImports, type BaseImportUse } from './name-deps-removed';
import { resolveObjectSpreadEdges } from './name-deps-spread';
import {
  diffExportMaps,
  extractRustPubItemMap,
  extractTsExportMap,
  markAllExportsAs,
  type ChangedSymbolInfo,
  type ExportedSymbol,
} from './name-deps-symbols';
import { mapFilesToUnits, projectFileToUnitMaps } from './plan-scc';
import { PortError, type GitDiffEntry, type SliceUnit, type TreeEntry } from './types';

export const DEFAULT_MAX_BLOB_BYTES = 4 * 1024 * 1024;
const BATCH_CHUNK_SIZE = 256;
const MAX_BATCH_PAYLOAD_BYTES = 16 * 1024 * 1024;
const NUL_SCAN_BYTES = 8000;
const TS_JS_EXT_RE = /\.(?:[cm]?[tj]s|[tj]sx)$/i;
const RUST_EXT_RE = /\.rs$/i;
const TS_RESOLVE_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

function isZeroOid(oid: string): boolean {
  return !oid || /^0+$/.test(oid);
}

export function forEachTextBlobBounded(
  repoRoot: string,
  oids: readonly string[],
  maxBlobBytes = DEFAULT_MAX_BLOB_BYTES,
  onBlob: (oid: string, text: string) => void = () => {},
  onOversized?: (oid: string, size: number) => void,
): void {
  const unique = [...new Set(oids.filter((o) => !isZeroOid(o)))];
  if (unique.length === 0) return;

  for (let start = 0; start < unique.length; start += BATCH_CHUNK_SIZE) {
    const chunk = unique.slice(start, start + BATCH_CHUNK_SIZE);
    const checkRes = runGitBuffer(
      repoRoot,
      ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'],
      { input: chunk.join('\n') + '\n', timeout: 30_000 },
    );
    if (!checkRes.ok || !checkRes.stdoutBuf) {
      throw new PortError('PORT_INTERNAL', `git cat-file --batch-check failed (status=${checkRes.status}): ${checkRes.stderr.trim() || 'no output'}`);
    }
    const subBatches: Array<{ oids: string[]; bytes: number }> = [];
    let curOids: string[] = [];
    let curBytes = 0;
    for (const line of checkRes.stdoutBuf.toString('utf8').split(/\r?\n/)) {
      const parts = line.trim().split(' ');
      if (parts.length >= 2 && parts[1] === 'missing') {
        throw new PortError('PORT_INTERNAL', `git blob missing in cat-file --batch-check: ${parts[0]}`);
      }
      if (parts.length < 3 || parts[1] !== 'blob') continue;
      const size = Number.parseInt(parts[2]!, 10);
      if (!Number.isFinite(size) || size < 0) continue;
      if (size > maxBlobBytes) {
        onOversized?.(parts[0]!, size);
        continue;
      }
      const est = size + 128;
      if (curOids.length > 0 && curBytes + est > MAX_BATCH_PAYLOAD_BYTES) {
        subBatches.push({ oids: curOids, bytes: curBytes });
        curOids = [];
        curBytes = 0;
      }
      curOids.push(parts[0]!);
      curBytes += est;
    }
    if (curOids.length > 0) subBatches.push({ oids: curOids, bytes: curBytes });

    for (const sub of subBatches) {
      const batchRes = runGitBuffer(repoRoot, ['cat-file', '--batch'], {
        input: sub.oids.join('\n') + '\n',
        timeout: 60_000,
        maxBuffer: Math.max(64 * 1024 * 1024, sub.bytes + 65_536),
      });
      if (!batchRes.ok || !batchRes.stdoutBuf) {
        throw new PortError('PORT_INTERNAL', `git cat-file --batch failed (status=${batchRes.status}): ${batchRes.stderr.trim() || 'no output'}`);
      }
      const buf = batchRes.stdoutBuf;
      let offset = 0;
      let seen = 0;
      while (offset < buf.length) {
        const nl = buf.indexOf(10, offset);
        if (nl < 0) throw new PortError('PORT_INTERNAL', 'truncated git cat-file --batch header');
        const hdr = buf.subarray(offset, nl).toString('utf8');
        offset = nl + 1;
        const parts = hdr.split(' ');
        if (parts.length < 3 || parts[1] !== 'blob') {
          throw new PortError('PORT_INTERNAL', `unexpected git cat-file --batch header: ${hdr}`);
        }
        const oid = parts[0]!;
        const size = Number.parseInt(parts[2]!, 10);
        if (!Number.isFinite(size) || size < 0 || offset + size > buf.length) {
          throw new PortError('PORT_INTERNAL', `truncated git cat-file --batch blob body for ${oid}`);
        }
        const body = buf.subarray(offset, offset + size);
        offset += size + 1;
        seen++;
        const scan = body.subarray(0, Math.min(body.length, NUL_SCAN_BYTES));
        if (!scan.includes(0)) onBlob(oid, body.toString('utf8'));
      }
      if (seen !== sub.oids.length) {
        throw new PortError('PORT_INTERNAL', `incomplete git cat-file --batch response: read ${seen} of ${sub.oids.length} blobs`);
      }
    }
  }
}

export function readTextBlobsBounded(
  repoRoot: string,
  oids: readonly string[],
  maxBlobBytes = DEFAULT_MAX_BLOB_BYTES,
  onOversized?: (oid: string, size: number) => void,
): Map<string, string> {
  const out = new Map<string, string>();
  forEachTextBlobBounded(repoRoot, oids, maxBlobBytes, (oid, text) => out.set(oid, text), onOversized);
  return out;
}

export function stripCodeComments(source: string, lang: 'ts' | 'rust' | 'python'): string {
  const out: string[] = [];
  let segStart = 0;
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (lang === 'python') {
      if (ch === '#') {
        if (i > segStart) out.push(source.slice(segStart, i));
        while (i < n && source[i] !== '\n') i++;
        segStart = i;
        continue;
      }
      if ((ch === '"' || ch === "'") && source[i + 1] === ch && source[i + 2] === ch) {
        const quote = ch + ch + ch;
        i += 3;
        while (i < n) {
          if (source[i] === '\\' && i + 1 < n) i += 2;
          else if (source.slice(i, i + 3) === quote) {
            i += 3;
            break;
          } else i++;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        i++;
        while (i < n && source[i] !== '\n') {
          if (source[i] === '\\' && i + 1 < n) i += 2;
          else if (source[i] === ch) {
            i++;
            break;
          } else i++;
        }
        continue;
      }
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      if (i > segStart) out.push(source.slice(segStart, i));
      while (i < n && source[i] !== '\n') i++;
      segStart = i;
      continue;
    }
    if (ch === '/' && next === '*') {
      if (i > segStart) out.push(source.slice(segStart, i));
      i += 2;
      let newlines = 0;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') newlines++;
        i++;
      }
      if (newlines > 0) out.push('\n'.repeat(newlines));
      i = Math.min(n, i + 2);
      segStart = i;
      continue;
    }
    if (ch === '"' || (lang === 'ts' && (ch === "'" || ch === '`'))) {
      i++;
      while (i < n) {
        if (source[i] === '\\' && i + 1 < n) i += 2;
        else if (source[i] === ch) {
          i++;
          break;
        } else i++;
      }
      continue;
    }
    i++;
  }
  if (segStart === 0) return source;
  if (segStart < n) out.push(source.slice(segStart));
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

export { findRustCrateRoots, expandRustUseTree, extractRustUsePaths, resolveRustUseTarget, type RustCrateRoot, type RustUseTarget } from './heritage-rust';

export interface NameLevelDiffEdgesResult {
  hardEdges: Map<string, Set<string>>;
  softEdges: Map<string, Set<string>>;
  fileHardEdges: Map<string, Set<string>>;
  fileSoftEdges: Map<string, Set<string>>;
  changedExportsByFile?: Map<string, Map<string, ChangedSymbolInfo>>;
  newFiles?: Set<string>;
  removedExportsByFile?: Map<string, Map<string, Set<string>>>;
  removedNamesByFile?: Map<string, Set<string>>;
  warnings: string[];
}

function formatOversizedBlobWarning(
  codeEntries: readonly GitDiffEntry[],
  oversizedOids: ReadonlyMap<string, number>,
  maxBlobBytes: number,
): string | null {
  if (oversizedOids.size === 0) return null;
  const pathSizes = new Map<string, number>();
  for (const e of codeEntries) {
    const newSize = oversizedOids.get(e.newOid);
    const oldSize = e.status !== 'A' && !isZeroOid(e.oldOid) ? oversizedOids.get(e.oldOid) : undefined;
    const maxSize = Math.max(newSize ?? 0, oldSize ?? 0);
    if (maxSize > 0) {
      pathSizes.set(e.path, Math.max(pathSizes.get(e.path) ?? 0, maxSize));
    }
  }
  if (pathSizes.size === 0) return null;
  const sorted = [...pathSizes.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const sample = sorted
    .slice(0, 5)
    .map(([p, sz]) => `${p} (${Math.ceil(sz / 1024)} KiB)`)
    .join(', ');
  const more = sorted.length > 5 ? ` (+${sorted.length - 5} more)` : '';
  return (
    `skipped name-level dependency scan for ${sorted.length} file(s) exceeding ` +
    `${Math.round(maxBlobBytes / 1024)} KiB (${maxBlobBytes} bytes): ${sample}${more}; ` +
    `add explicit member_map depends_on or commands.deps_cmd if ordering matters`
  );
}

interface PendingTsCheck {
  target: string;
  imp: TsNamedImport;
}

function recordRequiredAdditions(
  filePath: string,
  isRust: boolean,
  changed: ReadonlyMap<string, ChangedSymbolInfo>,
  gainedRequiredTs: Map<string, Set<string>>,
  gainedRequiredRust: Map<string, Set<string>>,
): void {
  for (const [sym, info] of changed) {
    if (info.change !== 'modified' || info.addedRequiredMembers.size === 0) continue;
    if (isRust) {
      if (info.kind !== 'trait') continue;
      let set = gainedRequiredRust.get(filePath);
      if (!set) {
        set = new Set();
        gainedRequiredRust.set(filePath, set);
      }
      set.add(sym);
    } else if (info.kind === 'interface' || info.kind === 'type' || (info.kind === 'class' && info.isAbstract)) {
      let set = gainedRequiredTs.get(filePath);
      if (!set) {
        set = new Set();
        gainedRequiredTs.set(filePath, set);
      }
      set.add(sym);
    }
  }
}

function resolvePendingBodyMatchEdges(opts: {
  repoRoot: string;
  maxBlobBytes: number;
  codeEntries: readonly GitDiffEntry[];
  changedExportsByFile: ReadonlyMap<string, Map<string, ChangedSymbolInfo>>;
  newFiles: ReadonlySet<string>;
  pendingTsByFile: ReadonlyMap<string, PendingTsCheck[]>;
  pendingRustByFile: ReadonlyMap<string, RustResolvedUse[]>;
  addFileEdge: (fromFile: string, toFile: string, strength: 'hard' | 'soft') => void;
}): void {
  const {
    repoRoot,
    maxBlobBytes,
    codeEntries,
    changedExportsByFile,
    newFiles,
    pendingTsByFile,
    pendingRustByFile,
    addFileEdge,
  } = opts;
  const oidToEntries = new Map<string, GitDiffEntry[]>();
  const oids: string[] = [];
  for (const e of codeEntries) {
    if (!pendingTsByFile.has(e.path) && !pendingRustByFile.has(e.path)) continue;
    let list = oidToEntries.get(e.newOid);
    if (!list) {
      list = [];
      oidToEntries.set(e.newOid, list);
      oids.push(e.newOid);
    }
    list.push(e);
  }
  if (oids.length === 0) return;

  forEachTextBlobBounded(repoRoot, oids, maxBlobBytes, (oid, raw) => {
    for (const e of oidToEntries.get(oid) ?? []) {
      const tsChecks = pendingTsByFile.get(e.path);
      if (tsChecks) {
        const clean = stripCodeComments(raw, 'ts');
        for (const { target, imp } of tsChecks) {
          const changedSyms = changedExportsByFile.get(target);
          if (!changedSyms || changedSyms.size === 0) continue;
          for (const binding of imp.bindings) {
            const info = changedSyms.get(binding.imported);
            if (info) addFileEdge(e.path, target, classifyTsSymbolImportEdge(clean, binding.localName, info, imp.isReExport));
          }
          if (imp.isDefault) {
            const info = changedSyms.get('default');
            if (info) {
              addFileEdge(
                e.path,
                target,
                classifyTsSymbolImportEdge(clean, imp.defaultLocal ?? 'default', info, imp.isReExport),
              );
            }
          }
          if (imp.isNamespace) {
            const nsStrength = classifyTsNamespaceImportEdge(clean, imp, changedSyms, false);
            if (nsStrength) addFileEdge(e.path, target, nsStrength);
          }
        }
      }
      const rustChecks = pendingRustByFile.get(e.path);
      if (rustChecks) {
        const clean = stripCodeComments(raw, 'rust');
        for (const resolved of rustChecks) {
          const strength = classifyRustUseEdge(
            clean,
            resolved,
            changedExportsByFile.get(resolved.file),
            newFiles.has(resolved.file),
          );
          if (strength) addFileEdge(e.path, resolved.file, strength);
        }
      }
    }
  });
}

interface ChangedMetadata {
  changedExportsByFile: Map<string, Map<string, ChangedSymbolInfo>>;
  newFiles: Set<string>;
  tsImportsByFile: Map<string, TsNamedImport[]>;
  rustUsesByFile: Map<string, RustUseTarget[]>;
  tsHeritageByFile: Map<string, TsFileHeritage>;
  rustHeritageByFile: Map<string, RustFileHeritage>;
  gainedRequiredTs: Map<string, Set<string>>;
  gainedRequiredRust: Map<string, Set<string>>;
  changedTsFiles: string[];
  changedRustFiles: string[];
  oversizedOids: Map<string, number>;
  baseImportsByFile: Map<string, BaseImportUse[]>;
  removedNamesByFile: Map<string, Set<string>>;
  memberChains: { byFile: Map<string, Set<string>>; propTypes: Map<string, Set<string>> };
}

function collectChangedFileMetadata(opts: {
  repoRoot: string;
  codeEntries: readonly GitDiffEntry[];
  treePaths: ReadonlySet<string>;
  maxBlobBytes: number;
  expandRust: (expr: string) => RustUseTarget[];
  resolveRustUse: (fromFile: string, target: RustUseTarget) => RustResolvedUse[];
}): ChangedMetadata {
  const { repoRoot, codeEntries, treePaths, maxBlobBytes, expandRust, resolveRustUse } = opts;
  const oversizedOids = new Map<string, number>();
  const onOversized = (oid: string, size: number) => oversizedOids.set(oid, size);
  const oldOidToEntries = new Map<string, GitDiffEntry[]>();
  const oldOids: string[] = [];
  const newOidToEntries = new Map<string, GitDiffEntry[]>();
  const newOids: string[] = [];
  for (const e of codeEntries) {
    let nList = newOidToEntries.get(e.newOid);
    if (!nList) {
      nList = [];
      newOidToEntries.set(e.newOid, nList);
      newOids.push(e.newOid);
    }
    nList.push(e);
    if (e.status !== 'A' && !isZeroOid(e.oldOid)) {
      let oList = oldOidToEntries.get(e.oldOid);
      if (!oList) {
        oList = [];
        oldOidToEntries.set(e.oldOid, oList);
        oldOids.push(e.oldOid);
      }
      oList.push(e);
    }
  }

  const oldExportsByFile = new Map<string, Map<string, ExportedSymbol>>();
  const baseImportsByFile = new Map<string, BaseImportUse[]>();
  const removedNamesByFile = new Map<string, Set<string>>();
  const memberChains = { byFile: new Map<string, Set<string>>(), propTypes: new Map<string, Set<string>>() };
  forEachTextBlobBounded(
    repoRoot,
    oldOids,
    maxBlobBytes,
    (oid, raw) => {
      for (const e of oldOidToEntries.get(oid) ?? []) {
        const isRust = RUST_EXT_RE.test(e.path);
        const cleanOld = stripCodeComments(raw, isRust ? 'rust' : 'ts');
        oldExportsByFile.set(e.path, isRust ? extractRustPubItemMap(cleanOld, expandRust) : extractTsExportMap(cleanOld));
        if (!isRust) baseImportsByFile.set(e.path, summarizeBaseImports(cleanOld));
      }
    },
    onOversized,
  );

  const changedExportsByFile = new Map<string, Map<string, ChangedSymbolInfo>>();
  const newFiles = new Set<string>();
  const tsImportsByFile = new Map<string, TsNamedImport[]>();
  const rustUsesByFile = new Map<string, RustUseTarget[]>();
  const tsHeritageByFile = new Map<string, TsFileHeritage>();
  const rustHeritageByFile = new Map<string, RustFileHeritage>();
  const gainedRequiredTs = new Map<string, Set<string>>();
  const gainedRequiredRust = new Map<string, Set<string>>();
  const changedTsFiles: string[] = [];
  const changedRustFiles: string[] = [];

  forEachTextBlobBounded(
    repoRoot,
    newOids,
    maxBlobBytes,
    (oid, raw) => {
      for (const e of newOidToEntries.get(oid) ?? []) {
        const isRust = RUST_EXT_RE.test(e.path);
        const cleanNew = stripCodeComments(raw, isRust ? 'rust' : 'ts');
        const newMap = isRust ? extractRustPubItemMap(cleanNew, expandRust) : extractTsExportMap(cleanNew);
        if (e.status === 'A' || isZeroOid(e.oldOid)) {
          newFiles.add(e.path);
          changedExportsByFile.set(e.path, markAllExportsAs(newMap, 'added'));
        } else {
          const oldMap = oldExportsByFile.get(e.path);
          oldExportsByFile.delete(e.path);
          if (!oldMap) {
            changedExportsByFile.set(
              e.path,
              markAllExportsAs(newMap, oversizedOids.has(e.oldOid) ? 'modified' : 'added'),
            );
          } else {
            const changed = diffExportMaps(oldMap, newMap);
            const removed = isRust ? [] : [...oldMap.keys()].filter((k) => !newMap.has(k));
            if (removed.length > 0) removedNamesByFile.set(e.path, new Set(removed));
            if (changed.size > 0) {
              changedExportsByFile.set(e.path, changed);
              recordRequiredAdditions(e.path, isRust, changed, gainedRequiredTs, gainedRequiredRust);
            }
          }
        }
        if (isRust) {
          changedRustFiles.push(e.path);
          rustUsesByFile.set(e.path, extractRustUsePaths(cleanNew));
          rustHeritageByFile.set(e.path, extractRustFileHeritage(cleanNew, e.path, extractRustUsePaths, resolveRustUse));
        } else {
          changedTsFiles.push(e.path);
          tsImportsByFile.set(e.path, extractTsNamedImports(cleanNew));
          recordMemberChains(cleanNew, e.path, memberChains.byFile, memberChains.propTypes);
          tsHeritageByFile.set(e.path, extractTsFileHeritage(cleanNew, e.path, treePaths, resolveTsSpecifier));
        }
      }
    },
    onOversized,
  );
  oldExportsByFile.clear();

  return {
    changedExportsByFile,
    newFiles,
    tsImportsByFile,
    rustUsesByFile,
    tsHeritageByFile,
    rustHeritageByFile,
    gainedRequiredTs,
    gainedRequiredRust,
    changedTsFiles,
    changedRustFiles,
    oversizedOids,
    baseImportsByFile,
    removedNamesByFile,
    memberChains,
  };
}

function classifyDirectAndQueuePending(opts: {
  codeEntries: readonly GitDiffEntry[];
  fileToUnit: ReadonlyMap<string, string>;
  treePaths: ReadonlySet<string>;
  meta: ChangedMetadata;
  resolveRustUse: (fromFile: string, target: RustUseTarget) => RustResolvedUse[];
  fileHardEdges: ReadonlyMap<string, Set<string>>;
  addFileEdge: (fromFile: string, toFile: string, strength: 'hard' | 'soft') => void;
}): { pendingTsByFile: Map<string, PendingTsCheck[]>; pendingRustByFile: Map<string, RustResolvedUse[]> } {
  const { codeEntries, fileToUnit, treePaths, meta, resolveRustUse, fileHardEdges, addFileEdge } = opts;
  const pendingTsByFile = new Map<string, PendingTsCheck[]>();
  const pendingRustByFile = new Map<string, RustResolvedUse[]>();

  for (const e of codeEntries) {
    for (const imp of meta.tsImportsByFile.get(e.path) ?? []) {
      const target = resolveTsSpecifier(e.path, imp.specifier, treePaths);
      if (!target || target === e.path || !fileToUnit.has(target)) continue;
      if (meta.newFiles.has(target)) {
        addFileEdge(e.path, target, 'hard');
        continue;
      }
      const changedSyms = meta.changedExportsByFile.get(target);
      if (!changedSyms || changedSyms.size === 0) continue;
      let needsBody = false;
      for (const binding of imp.bindings) {
        const info = changedSyms.get(binding.imported);
        if (!info) continue;
        if (info.change === 'added') addFileEdge(e.path, target, 'hard');
        else needsBody = true;
      }
      if (imp.isDefault) {
        const info = changedSyms.get('default');
        if (info) {
          if (info.change === 'added') addFileEdge(e.path, target, 'hard');
          else needsBody = true;
        }
      }
      if (imp.isNamespace) needsBody = true;
      if (needsBody && !fileHardEdges.get(e.path)?.has(target)) {
        let list = pendingTsByFile.get(e.path);
        if (!list) {
          list = [];
          pendingTsByFile.set(e.path, list);
        }
        list.push({ target, imp });
      }
    }
    for (const useTarget of meta.rustUsesByFile.get(e.path) ?? []) {
      for (const resolved of resolveRustUse(e.path, useTarget)) {
        if (resolved.file === e.path || !fileToUnit.has(resolved.file)) continue;
        if (resolved.isModDecl || meta.newFiles.has(resolved.file)) {
          addFileEdge(e.path, resolved.file, 'hard');
          continue;
        }
        const changedSyms = meta.changedExportsByFile.get(resolved.file);
        if (!changedSyms || changedSyms.size === 0) continue;
        if (resolved.symbol) {
          const info = changedSyms.get(resolved.symbol);
          if (!info) continue;
          if (info.change === 'added') {
            addFileEdge(e.path, resolved.file, 'hard');
            continue;
          }
        }
        if (!fileHardEdges.get(e.path)?.has(resolved.file)) {
          let list = pendingRustByFile.get(e.path);
          if (!list) {
            list = [];
            pendingRustByFile.set(e.path, list);
          }
          list.push(resolved);
        }
      }
    }
  }
  return { pendingTsByFile, pendingRustByFile };
}

export function extractNameLevelDiffEdges(opts: {
  repoRoot: string;
  diffEntries: readonly GitDiffEntry[];
  trunkTree: ReadonlyMap<string, TreeEntry>;
  units: ReadonlyMap<string, SliceUnit>;
  trunkSha?: string;
  maxBlobBytes?: number;
}): NameLevelDiffEdgesResult {
  const { repoRoot, diffEntries, trunkTree, units, trunkSha, maxBlobBytes = DEFAULT_MAX_BLOB_BYTES } = opts;
  const hardEdges = new Map<string, Set<string>>();
  const softEdges = new Map<string, Set<string>>();
  const fileHardEdges = new Map<string, Set<string>>();
  const fileSoftEdges = new Map<string, Set<string>>();
  const warnings: string[] = [];
  for (const id of units.keys()) {
    hardEdges.set(id, new Set());
    softEdges.set(id, new Set());
  }

  const fileToUnit = mapFilesToUnits(units);
  const deletedTs = diffEntries.filter((e) => e.status === 'D' && !e.binary && !e.symlink && fileToUnit.has(e.path) && TS_JS_EXT_RE.test(e.path));
  const codeEntries = diffEntries.filter(
    (e) =>
      e.status !== 'D' &&
      !e.binary &&
      !e.symlink &&
      fileToUnit.has(e.path) &&
      (TS_JS_EXT_RE.test(e.path) || RUST_EXT_RE.test(e.path)),
  );
  if (codeEntries.length + deletedTs.length < 2) return { hardEdges, softEdges, fileHardEdges, fileSoftEdges, warnings };

  const addFileEdge = (fromFile: string, toFile: string, strength: 'hard' | 'soft') => {
    if (fromFile === toFile) return;
    const h = fileHardEdges.get(fromFile) ?? fileHardEdges.set(fromFile, new Set()).get(fromFile)!;
    const s = fileSoftEdges.get(fromFile) ?? fileSoftEdges.set(fromFile, new Set()).get(fromFile)!;
    if (strength === 'hard') {
      h.add(toFile);
      s.delete(toFile);
    } else if (!h.has(toFile)) {
      s.add(toFile);
    }
  };

  const treePaths = new Set(trunkTree.keys());
  const crateRoots = findRustCrateRoots(treePaths);
  const expandRust = (expr: string) => expandRustUseTree(expr, []);
  const resolveRustUse = (fromFile: string, target: RustUseTarget) =>
    resolveRustUseTarget(fromFile, target, treePaths, crateRoots);

  const meta = collectChangedFileMetadata({
    repoRoot,
    codeEntries,
    treePaths,
    maxBlobBytes,
    expandRust,
    resolveRustUse,
  });
  const oversizedWarning = formatOversizedBlobWarning(codeEntries, meta.oversizedOids, maxBlobBytes);
  if (oversizedWarning) warnings.push(oversizedWarning);

  const { pendingTsByFile, pendingRustByFile } = classifyDirectAndQueuePending({
    codeEntries,
    fileToUnit,
    treePaths,
    meta,
    resolveRustUse,
    fileHardEdges,
    addFileEdge,
  });

  resolvePendingBodyMatchEdges({
    repoRoot,
    maxBlobBytes,
    codeEntries,
    changedExportsByFile: meta.changedExportsByFile,
    newFiles: meta.newFiles,
    pendingTsByFile,
    pendingRustByFile,
    addFileEdge,
  });

  extractRequiredMemberHeritageEdges({
    repoRoot,
    trunkSha,
    trunkTree,
    treePaths,
    maxBlobBytes,
    changedTsFiles: meta.changedTsFiles,
    changedRustFiles: meta.changedRustFiles,
    gainedRequiredTs: meta.gainedRequiredTs,
    gainedRequiredRust: meta.gainedRequiredRust,
    changedExportsByFile: meta.changedExportsByFile,
    tsImportsByFile: meta.tsImportsByFile,
    memberChains: meta.memberChains,
    fileHardEdges,
    tsHeritageByFile: meta.tsHeritageByFile,
    rustHeritageByFile: meta.rustHeritageByFile,
    streamBlobs: forEachTextBlobBounded,
    stripComments: stripCodeComments,
    resolveTs: resolveTsSpecifier,
    extractRustUses: extractRustUsePaths,
    resolveRustUse,
    addHardFileEdge: (fromFile, toFile) => addFileEdge(fromFile, toFile, 'hard'),
  });

  resolveObjectSpreadEdges({
    repoRoot,
    codeEntries,
    treePaths,
    maxBlobBytes,
    changedExportsByFile: meta.changedExportsByFile,
    tsImportsByFile: meta.tsImportsByFile,
    resolveTs: resolveTsSpecifier,
    streamBlobs: forEachTextBlobBounded,
    stripComments: stripCodeComments,
    addHardFileEdge: (fromFile, toFile) => addFileEdge(fromFile, toFile, 'hard'),
  });

  const deletedByOid = new Map(deletedTs.map((e) => [e.oldOid, e.path] as const));
  forEachTextBlobBounded(repoRoot, [...deletedByOid.keys()], maxBlobBytes, (oid, raw) => {
    meta.baseImportsByFile.set(deletedByOid.get(oid)!, summarizeBaseImports(stripCodeComments(raw, 'ts')));
  });
  const removedExportsByFile = collectRemovedExportEdges({
    diffEntries,
    baseImportsByFile: meta.baseImportsByFile,
    trunkImportsByFile: meta.tsImportsByFile,
    removedNamesByFile: meta.removedNamesByFile,
    treePaths,
    resolveTs: resolveTsSpecifier,
    hasUnit: (f) => fileToUnit.has(f),
    addHardFileEdge: (fromFile, toFile) => addFileEdge(fromFile, toFile, 'hard'),
  });

  projectFileToUnitMaps(fileHardEdges, fileSoftEdges, fileToUnit, hardEdges, softEdges);
  return {
    removedExportsByFile,
    removedNamesByFile: meta.removedNamesByFile,
    hardEdges,
    softEdges,
    fileHardEdges,
    fileSoftEdges,
    changedExportsByFile: meta.changedExportsByFile,
    newFiles: meta.newFiles,
    warnings,
  };
}

export { orderUnitsWithSoftEdgeBreaking, tarjanScc, topoOrderSccs } from './plan-scc';
