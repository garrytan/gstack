import type { ResolveTsFn } from './heritage-deps';
import type { StreamBlobsFn, StripCommentsFn } from './heritage-rust';
import {
  extractTsNamedImports,
  importerReferencesAnyMember,
  type TsNamedImport,
} from './name-deps-match';
import {
  escapeRegExp,
  findMatchingClose,
  parseTsMemberChunk,
  skipQuoted,
  splitTopLevelBody,
  type ChangedSymbolInfo,
} from './name-deps-symbols';
import type { GitDiffEntry } from './types';

export interface SpreadObjectInfo {
  hasSpread: boolean;
  explicitKeys: Set<string>;
  keysBeforeSpread: Set<string>;
  targetNames: Set<string>;
  immediateMemberAccess: Set<string>;
}

const IDENT_CONT_RE = /[A-Za-z0-9_$.]/;

export function findSpreadObjectLiterals(cleanSource: string, localRef: string): SpreadObjectInfo {
  const explicitKeys = new Set<string>();
  const keysBeforeSpread = new Set<string>();
  const targetNames = new Set<string>();
  const immediateMemberAccess = new Set<string>();
  let hasSpread = false;

  const stack: Array<{ ch: '{' | '(' | '['; idx: number }> = [];
  const n = cleanSource.length;
  let i = 0;
  while (i < n) {
    const ch = cleanSource[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipQuoted(cleanSource, i, n);
      continue;
    }
    if (ch === '{' || ch === '(' || ch === '[') {
      stack.push({ ch, idx: i });
      i++;
      continue;
    }
    if (ch === '}' || ch === ')' || ch === ']') {
      const expected = ch === '}' ? '{' : ch === ')' ? '(' : '[';
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k]!.ch === expected) {
          stack.length = k;
          break;
        }
      }
      i++;
      continue;
    }
    if (ch === '.' && cleanSource[i + 1] === '.' && cleanSource[i + 2] === '.') {
      const top = stack[stack.length - 1];
      if (top && top.ch === '{') {
        let refStart = i + 3;
        while (refStart < n && /\s/.test(cleanSource[refStart]!)) refStart++;
        const refEnd = refStart + localRef.length;
        if (
          cleanSource.startsWith(localRef, refStart) &&
          (refEnd >= n || !IDENT_CONT_RE.test(cleanSource[refEnd]!))
        ) {
          const closeBrace = findMatchingClose(cleanSource, top.idx, '{', '}');
          if (closeBrace > top.idx) {
            hasSpread = true;
            const body = cleanSource.slice(top.idx + 1, closeBrace);
            const relSpread = i - (top.idx + 1);
            for (const chunk of splitTopLevelBody(body, false)) {
              const parsed = parseTsMemberChunk(chunk, 'object');
              if (parsed) explicitKeys.add(parsed.name);
            }
            for (const chunk of splitTopLevelBody(body.slice(0, relSpread), false)) {
              const parsed = parseTsMemberChunk(chunk, 'object');
              if (parsed) keysBeforeSpread.add(parsed.name);
            }
            const before = cleanSource.slice(Math.max(0, top.idx - 200), top.idx);
            const assignM = /([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=;\n]{0,120})?=(?!=)\s*(?:\(\s*)?$/.exec(before);
            if (assignM) targetNames.add(assignM[1]!);
            const after = cleanSource.slice(closeBrace + 1, Math.min(n, closeBrace + 120));
            const immDot = /^\s*\)?\s*\??\.\s*([A-Za-z_$][A-Za-z0-9_$]*)/.exec(after);
            if (immDot) immediateMemberAccess.add(immDot[1]!);
            const immBrk = /^\s*\)?\s*(?:\??\.)?\[\s*['"]([A-Za-z_$][A-Za-z0-9_$-]*)['"]\s*\]/.exec(after);
            if (immBrk) immediateMemberAccess.add(immBrk[1]!);
          }
        }
      }
      i += 3;
      continue;
    }
    i++;
  }
  return { hasSpread, explicitKeys, keysBeforeSpread, targetNames, immediateMemberAccess };
}

function isZeroOid(oid: string): boolean {
  return !oid || /^0+$/.test(oid);
}

interface PendingSpreadRef {
  objFile: string;
  exportedName: string;
  localRef: string;
  addedKeys: ReadonlySet<string>;
}

interface PendingBaseCheck extends PendingSpreadRef {
  trunkSpread: SpreadObjectInfo;
}

function findBaseLocalRef(
  cleanBase: string,
  spreaderFile: string,
  objFile: string,
  exportedName: string,
  fallbackLocalRef: string,
  treePaths: ReadonlySet<string>,
  resolveTs: ResolveTsFn,
): string {
  for (const imp of extractTsNamedImports(cleanBase)) {
    if (imp.isReExport) continue;
    const target = resolveTs(spreaderFile, imp.specifier, treePaths);
    if (target !== objFile) continue;
    if (exportedName === 'default' && imp.isDefault && imp.defaultLocal) return imp.defaultLocal;
    for (const b of imp.bindings) {
      if (b.imported === exportedName) return b.localName;
    }
    if (imp.isNamespace && imp.namespaceAlias) return imp.namespaceAlias + '.' + exportedName;
  }
  return fallbackLocalRef;
}

function collectPendingSpreadRefs(
  changedExportsByFile: ReadonlyMap<string, Map<string, ChangedSymbolInfo>>,
  tsImportsByFile: ReadonlyMap<string, TsNamedImport[]>,
  treePaths: ReadonlySet<string>,
  resolveTs: ResolveTsFn,
): Map<string, PendingSpreadRef[]> {
  const growingObjects = new Map<string, Map<string, ReadonlySet<string>>>();
  for (const [objFile, syms] of changedExportsByFile) {
    for (const [symName, info] of syms) {
      if (info.kind === 'object' && info.change === 'modified' && info.addedMembers.size > 0) {
        let map = growingObjects.get(objFile);
        if (!map) {
          map = new Map();
          growingObjects.set(objFile, map);
        }
        map.set(symName, info.addedMembers);
      }
    }
  }
  const pendingTrunk = new Map<string, PendingSpreadRef[]>();
  if (growingObjects.size === 0) return pendingTrunk;

  for (const [spreaderFile, imports] of tsImportsByFile) {
    for (const imp of imports) {
      if (imp.isReExport) continue;
      const target = resolveTs(spreaderFile, imp.specifier, treePaths);
      if (!target || target === spreaderFile) continue;
      const objSyms = growingObjects.get(target);
      if (!objSyms) continue;
      const pushRef = (exportedName: string, localRef: string, addedKeys: ReadonlySet<string>) => {
        let list = pendingTrunk.get(spreaderFile);
        if (!list) {
          list = [];
          pendingTrunk.set(spreaderFile, list);
        }
        list.push({ objFile: target, exportedName, localRef, addedKeys });
      };
      for (const b of imp.bindings) {
        const addedKeys = objSyms.get(b.imported);
        if (addedKeys) pushRef(b.imported, b.localName, addedKeys);
      }
      if (imp.isDefault && imp.defaultLocal) {
        const addedKeys = objSyms.get('default');
        if (addedKeys) pushRef('default', imp.defaultLocal, addedKeys);
      }
      if (imp.isNamespace && imp.namespaceAlias) {
        for (const [exportedName, addedKeys] of objSyms) {
          pushRef(exportedName, imp.namespaceAlias + '.' + exportedName, addedKeys);
        }
      }
    }
  }
  return pendingTrunk;
}

function spreadTargetAccessesAddedKey(
  cleanTrunk: string,
  trunkSpread: SpreadObjectInfo,
  addedKeys: ReadonlySet<string>,
): boolean {
  for (const k of addedKeys) {
    if (trunkSpread.immediateMemberAccess.has(k)) return true;
  }
  const emptySet = new Set<string>();
  const kAlt = [...addedKeys].map(escapeRegExp).join('|');
  for (const targetName of trunkSpread.targetNames) {
    if (importerReferencesAnyMember(cleanTrunk, targetName, addedKeys, emptySet, emptySet)) return true;
    const escName = escapeRegExp(targetName);
    if (new RegExp(`(?<![A-Za-z0-9_$])${escName}\\s*\\??\\.\\s*(?:${kAlt})(?![A-Za-z0-9_$])`).test(cleanTrunk)) {
      return true;
    }
  }
  return false;
}

function checkBaseSpreadConflicts(opts: {
  repoRoot: string;
  entryByPath: ReadonlyMap<string, GitDiffEntry>;
  pendingBase: ReadonlyMap<string, PendingBaseCheck[]>;
  treePaths: ReadonlySet<string>;
  maxBlobBytes: number;
  resolveTs: ResolveTsFn;
  streamBlobs: StreamBlobsFn;
  stripComments: StripCommentsFn;
  addHardFileEdge: (fromFile: string, toFile: string) => void;
}): void {
  const { repoRoot, entryByPath, pendingBase, treePaths, maxBlobBytes, resolveTs, streamBlobs, stripComments, addHardFileEdge } = opts;
  const oldOidToPaths = new Map<string, string[]>();
  const oldOids: string[] = [];
  for (const p of pendingBase.keys()) {
    const e = entryByPath.get(p);
    if (!e || isZeroOid(e.oldOid)) continue;
    let list = oldOidToPaths.get(e.oldOid);
    if (!list) {
      list = [];
      oldOidToPaths.set(e.oldOid, list);
      oldOids.push(e.oldOid);
    }
    list.push(p);
  }
  if (oldOids.length === 0) return;

  streamBlobs(repoRoot, oldOids, maxBlobBytes, (oid, raw) => {
    const cleanBase = stripComments(raw, 'ts');
    for (const spreaderFile of oldOidToPaths.get(oid) ?? []) {
      for (const check of pendingBase.get(spreaderFile) ?? []) {
        const baseLocal = findBaseLocalRef(
          cleanBase,
          spreaderFile,
          check.objFile,
          check.exportedName,
          check.localRef,
          treePaths,
          resolveTs,
        );
        const baseSpread = findSpreadObjectLiterals(cleanBase, baseLocal);
        if (!baseSpread.hasSpread) continue;
        let movedKey = false;
        let overwritesBaseKey = false;
        for (const k of check.addedKeys) {
          if (baseSpread.explicitKeys.has(k) && !check.trunkSpread.explicitKeys.has(k)) {
            movedKey = true;
            break;
          }
          if (baseSpread.keysBeforeSpread.has(k)) overwritesBaseKey = true;
        }
        if (movedKey) {
          addHardFileEdge(spreaderFile, check.objFile);
          addHardFileEdge(check.objFile, spreaderFile);
        } else if (overwritesBaseKey) {
          addHardFileEdge(check.objFile, spreaderFile);
        }
      }
    }
  });
}

export function resolveObjectSpreadEdges(opts: {
  repoRoot: string;
  codeEntries: readonly GitDiffEntry[];
  treePaths: ReadonlySet<string>;
  maxBlobBytes: number;
  changedExportsByFile: ReadonlyMap<string, Map<string, ChangedSymbolInfo>>;
  tsImportsByFile: ReadonlyMap<string, TsNamedImport[]>;
  resolveTs: ResolveTsFn;
  streamBlobs: StreamBlobsFn;
  stripComments: StripCommentsFn;
  addHardFileEdge: (fromFile: string, toFile: string) => void;
}): void {
  const { repoRoot, codeEntries, treePaths, maxBlobBytes, changedExportsByFile, tsImportsByFile, resolveTs, streamBlobs, stripComments, addHardFileEdge } = opts;
  const pendingTrunk = collectPendingSpreadRefs(changedExportsByFile, tsImportsByFile, treePaths, resolveTs);
  if (pendingTrunk.size === 0) return;

  const entryByPath = new Map<string, GitDiffEntry>();
  for (const e of codeEntries) entryByPath.set(e.path, e);

  const newOidToPaths = new Map<string, string[]>();
  const newOids: string[] = [];
  for (const p of pendingTrunk.keys()) {
    const e = entryByPath.get(p);
    if (!e || isZeroOid(e.newOid)) continue;
    let list = newOidToPaths.get(e.newOid);
    if (!list) {
      list = [];
      newOidToPaths.set(e.newOid, list);
      newOids.push(e.newOid);
    }
    list.push(p);
  }
  if (newOids.length === 0) return;

  const pendingBase = new Map<string, PendingBaseCheck[]>();
  streamBlobs(repoRoot, newOids, maxBlobBytes, (oid, raw) => {
    const cleanTrunk = stripComments(raw, 'ts');
    for (const spreaderFile of newOidToPaths.get(oid) ?? []) {
      const e = entryByPath.get(spreaderFile);
      for (const ref of pendingTrunk.get(spreaderFile) ?? []) {
        const trunkSpread = findSpreadObjectLiterals(cleanTrunk, ref.localRef);
        if (!trunkSpread.hasSpread) continue;
        if (spreadTargetAccessesAddedKey(cleanTrunk, trunkSpread, ref.addedKeys)) {
          addHardFileEdge(spreaderFile, ref.objFile);
        }
        if (e && e.status !== 'A' && !isZeroOid(e.oldOid)) {
          let list = pendingBase.get(spreaderFile);
          if (!list) {
            list = [];
            pendingBase.set(spreaderFile, list);
          }
          list.push({ ...ref, trunkSpread });
        }
      }
    }
  });

  if (pendingBase.size > 0) {
    checkBaseSpreadConflicts({
      repoRoot,
      entryByPath,
      pendingBase,
      treePaths,
      maxBlobBytes,
      resolveTs,
      streamBlobs,
      stripComments,
      addHardFileEdge,
    });
  }
}
