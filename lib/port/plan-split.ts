import { findRustCrateRoots, type NameLevelDiffEdgesResult } from './name-deps';
import { isOversizedSplittableScc, runPerFilePass, type OrderedSccs, type SplitPassState } from './plan-hunk-split';
import { restoreSplitGraph, snapshotSplitGraph, tryJointSplitScc } from './plan-joint-split';
import { orderUnitsWithSoftEdgeBreaking } from './plan-scc';
import type { GitDiffEntry, LineCountMode, MemberMapEntry, SliceUnit, TreeEntry } from './types';

export function splitOversizedSccFileHunks(opts: {
  repoRoot: string;
  units: Map<string, SliceUnit>;
  diffEntries: readonly GitDiffEntry[];
  trunkTree: ReadonlyMap<string, TreeEntry>;
  memberMap: readonly MemberMapEntry[];
  hardEdges: Map<string, Set<string>>;
  softEdges: Map<string, Set<string>>;
  name?: NameLevelDiffEdgesResult;
  cap: number;
  lineMode: LineCountMode;
  initialOrdered: OrderedSccs;
}): OrderedSccs {
  const { repoRoot, units, diffEntries, trunkTree, memberMap, hardEdges, softEdges, cap, lineMode } = opts;
  const { changedExportsByFile, newFiles, fileHardEdges, removedExportsByFile } = opts.name ?? {};
  if (!changedExportsByFile || !newFiles) return opts.initialOrdered;

  const entryByPath = new Map<string, GitDiffEntry>();
  const basePaths = new Set(trunkTree.keys());
  for (const e of diffEntries) {
    entryByPath.set(e.path, e);
    basePaths.add(e.status.startsWith('R') && e.oldPath ? e.oldPath : e.path);
  }
  const memberIdsWithExplicitDeps = new Set<string>();
  for (const m of memberMap) {
    if ((m.depends_on?.length ?? 0) > 0) {
      memberIdsWithExplicitDeps.add(m.id);
      for (const dep of m.depends_on ?? []) memberIdsWithExplicitDeps.add(dep);
    }
  }
  const treePaths = new Set(trunkTree.keys());
  const fileToUnitId = new Map<string, string>();
  for (const [uid, u] of units) {
    for (const f of u.files) fileToUnitId.set(f, uid);
  }
  const st: SplitPassState = {
    repoRoot, units, hardEdges, softEdges, fileHardEdges, changedExportsByFile, newFiles, cap, lineMode,
    entryByPath, memberIdsWithExplicitDeps, treePaths, crateRoots: findRustCrateRoots(treePaths), fileToUnitId,
  };
  const graphMaps = { units, hardEdges, softEdges, fileToUnitId };
  const before = snapshotSplitGraph(graphMaps);
  const perFile = runPerFilePass(st, opts.initialOrdered);
  if (!perFile.sccs.some((comp) => isOversizedSplittableScc(units, comp, cap))) return perFile;

  const afterPerFile = snapshotSplitGraph(graphMaps);
  restoreSplitGraph(graphMaps, before);
  const unsplittableUnitIds = new Set<string>();
  for (const uid of units.keys()) {
    const baseId = uid.endsWith(':strict') ? uid.slice(0, -':strict'.length) : uid;
    if (!baseId.startsWith('file:') && memberIdsWithExplicitDeps.has(baseId)) unsplittableUnitIds.add(uid);
  }
  let jointSplitAny = false;
  for (const comp of opts.initialOrdered.sccs) {
    if (!isOversizedSplittableScc(units, comp, cap)) continue;
    const done = tryJointSplitScc(
      {
        repoRoot, units, hardEdges, softEdges, entryByPath, fileHardEdges: fileHardEdges ?? new Map(), changedExportsByFile,
        removedExportsByFile, newFiles, treePaths, basePaths, fileToUnitId, unsplittableUnitIds, cap, lineMode,
      },
      comp,
    );
    jointSplitAny = jointSplitAny || done;
  }
  if (!jointSplitAny) {
    restoreSplitGraph(graphMaps, afterPerFile);
    return perFile;
  }
  return runPerFilePass(st, orderUnitsWithSoftEdgeBreaking(units, hardEdges, softEdges, cap));
}
