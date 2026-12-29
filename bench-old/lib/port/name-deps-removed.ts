import { extractTsNamedImports, type TsNamedImport } from './name-deps-match';
import type { GitDiffEntry } from './types';

export interface BaseImportUse {
  specifier: string;
  names: Set<string>;
}

const TS_JS_EXT_RE = /\.(?:[cm]?[tj]s|[tj]sx)$/i;

/** What a file imported, per module, at its base revision: named, default, and namespace-member uses. */
export function summarizeBaseImports(cleanOld: string): BaseImportUse[] {
  const out: BaseImportUse[] = [];
  for (const imp of extractTsNamedImports(cleanOld)) {
    const names = new Set<string>(imp.bindings.map((b) => b.imported));
    if (imp.isDefault) names.add('default');
    if (imp.isNamespace && imp.namespaceAlias) {
      const alias = imp.namespaceAlias.replace(/\$/g, '\\$');
      for (const m of cleanOld.matchAll(new RegExp(`(?<![A-Za-z0-9_$.])${alias}\\s*\\??\\.\\s*([A-Za-z_$][A-Za-z0-9_$]*)`, 'g'))) names.add(m[1]!);
    }
    out.push({ specifier: imp.specifier, names });
  }
  for (const m of cleanOld.matchAll(/(?:(?:^|[;\n])\s*import\s+|\brequire\s*\(\s*)['"]([^'"]+)['"]/g)) {
    out.push({ specifier: m[1]!, names: new Set() });
  }
  return out;
}

/**
 * When trunk removes an export (or deletes or renames the file) that another changed file imported at base,
 * the importer has to drop that import no later than the exporter drops the name. Emits exporter -> importer
 * hard edges and returns exporter -> importer -> removed names.
 */
export function collectRemovedExportEdges(opts: {
  diffEntries: readonly GitDiffEntry[];
  baseImportsByFile: ReadonlyMap<string, BaseImportUse[]>;
  trunkImportsByFile: ReadonlyMap<string, TsNamedImport[]>;
  removedNamesByFile: ReadonlyMap<string, ReadonlySet<string>>;
  treePaths: ReadonlySet<string>;
  resolveTs: (fromFile: string, specifier: string, paths: ReadonlySet<string>) => string | null;
  hasUnit: (file: string) => boolean;
  addHardFileEdge: (fromFile: string, toFile: string) => void;
}): Map<string, Map<string, Set<string>>> {
  const { diffEntries, baseImportsByFile, trunkImportsByFile, removedNamesByFile, treePaths, resolveTs, hasUnit, addHardFileEdge } = opts;
  const out = new Map<string, Map<string, Set<string>>>();
  const basePaths = new Set(treePaths);
  const goneTo = new Map<string, string>();
  const basePathOf = new Map<string, string>();
  for (const e of diffEntries) {
    if (e.status === 'D') {
      basePaths.add(e.path);
      if (TS_JS_EXT_RE.test(e.path)) goneTo.set(e.path, e.path);
    } else if (e.status.startsWith('R') && e.oldPath && e.oldPath !== e.path) {
      basePaths.add(e.oldPath);
      basePathOf.set(e.path, e.oldPath);
      if (TS_JS_EXT_RE.test(e.oldPath)) goneTo.set(e.oldPath, e.path);
    }
  }
  if (goneTo.size === 0 && removedNamesByFile.size === 0) return out;

  for (const [importer, uses] of baseImportsByFile) {
    const importerBase = basePathOf.get(importer) ?? importer;
    let trunkPairs: Set<string> | null = null;
    for (const use of uses) {
      const target = resolveTs(importerBase, use.specifier, basePaths);
      if (!target || target === importerBase) continue;
      const owner = goneTo.get(target) ?? target;
      if (owner === importer || !hasUnit(owner) || !hasUnit(importer)) continue;
      const gone = goneTo.has(target);
      const removed = removedNamesByFile.get(target);
      if (!gone && !removed) continue;
      if (!trunkPairs) {
        trunkPairs = new Set();
        for (const imp of trunkImportsByFile.get(importer) ?? []) {
          const t = resolveTs(importer, imp.specifier, treePaths);
          if (!t) continue;
          for (const b of imp.bindings) trunkPairs.add(t + '\0' + b.imported);
          if (imp.isDefault) trunkPairs.add(t + '\0default');
        }
      }
      const names = gone
        ? new Set(use.names.size > 0 ? use.names : ['*'])
        : new Set([...use.names].filter((n) => removed!.has(n) && !trunkPairs!.has(target + '\0' + n)));
      if (names.size === 0) continue;
      addHardFileEdge(owner, importer);
      let byImporter = out.get(owner);
      if (!byImporter) {
        byImporter = new Map();
        out.set(owner, byImporter);
      }
      const acc = byImporter.get(importer) ?? new Set<string>();
      for (const n of names) acc.add(n);
      byImporter.set(importer, acc);
    }
  }
  return out;
}

/** Two-level property chains (`x.prop.member`) and `prop: Type` hints, used to resolve members reached through a property. */
export function recordMemberChains(
  cleanSource: string,
  filePath: string,
  chainsByFile: Map<string, Set<string>>,
  propTypes: Map<string, Set<string>>,
): void {
  const chains = new Set<string>();
  for (const m of cleanSource.matchAll(/\.\s*([A-Za-z_$][A-Za-z0-9_$]*)(?=\s*(?:!|\?)?\.\s*([A-Za-z_$][A-Za-z0-9_$]*))/g)) {
    chains.add(m[1]! + '\0' + m[2]!);
  }
  if (chains.size > 0) chainsByFile.set(filePath, chains);
  for (const m of cleanSource.matchAll(/(?<![A-Za-z0-9_$])([A-Za-z_$][A-Za-z0-9_$]*)\s*\??\s*:\s*(?:readonly\s+)?([A-Z][A-Za-z0-9_$]*)/g)) {
    let set = propTypes.get(m[1]!);
    if (!set) {
      set = new Set();
      propTypes.set(m[1]!, set);
    }
    set.add(m[2]!);
  }
}
