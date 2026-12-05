import type { GitDiffEntry, MemberMapEntry, SliceFilePart, SliceUnit } from './types';

function shellQuote(arg: string): string {
  if (/^[a-zA-Z0-9._/@:-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

export function buildCutRecipe(
  cutMode: 'base_ancestor_of_trunk' | 'diverged_3way',
  mergeBase: string,
  trunkRef: string,
  presentFiles: string[],
  deletedFiles: string[],
  fileParts?: readonly SliceFilePart[],
): string[] {
  const cmds: string[] = [];
  if (cutMode === 'base_ancestor_of_trunk') {
    if (presentFiles.length > 0) {
      cmds.push(`git --literal-pathspecs restore --source=${shellQuote(trunkRef)} --staged --worktree -- ${presentFiles.map(shellQuote).join(' ')}`);
    }
    if (deletedFiles.length > 0) {
      cmds.push(`git --literal-pathspecs rm -- ${deletedFiles.map(shellQuote).join(' ')}`);
    }
  } else {
    const allPaths = [...new Set([...presentFiles, ...deletedFiles])].sort();
    if (allPaths.length > 0) {
      cmds.push(
        `git --literal-pathspecs diff --binary ${mergeBase.slice(0, 12)} ${shellQuote(trunkRef)} -- ${allPaths.map(shellQuote).join(' ')} | git apply --3way`,
      );
    }
  }
  for (const part of fileParts ?? []) {
    cmds.push(`# apply file_part ${part.part_id} (${part.lines} lines) via git apply from plan.json file_parts`);
  }
  return cmds;
}

export interface ClassifiedFileLike {
  entry: GitDiffEntry;
  lines: number;
  excluded: boolean;
  countedSource: boolean;
  uncountableBinarySource: boolean;
  strict: boolean;
  strictReasons: string[];
}

export function buildUnitFromClassified(
  unitId: string,
  items: readonly ClassifiedFileLike[],
  strict: boolean,
): SliceUnit {
  const unit: SliceUnit = {
    id: unitId,
    files: [],
    deleted_files: [],
    source_lines: 0,
    excluded_lines: 0,
    strict,
    strict_reasons: [],
    depends_on: [],
    parity_files: [],
  };
  for (const cls of items) {
    const entry = cls.entry;
    if (entry.status === 'D') {
      unit.deleted_files.push(entry.path);
    } else {
      unit.files.push(entry.path);
      if (entry.status.startsWith('R') && entry.oldPath && entry.oldPath !== entry.path) {
        unit.deleted_files.push(entry.oldPath);
      }
    }
    if (cls.countedSource) unit.source_lines += cls.lines;
    else if (cls.excluded) unit.excluded_lines += cls.lines;
    if (cls.strict) {
      unit.strict = true;
      for (const r of cls.strictReasons) {
        if (!unit.strict_reasons.includes(r)) unit.strict_reasons.push(r);
      }
    }
  }
  unit.files.sort();
  unit.deleted_files.sort();
  return unit;
}

export function expandUnitIds(baseId: string, unitIds: ReadonlySet<string>): string[] {
  const out: string[] = [];
  if (unitIds.has(baseId)) out.push(baseId);
  const strictId = baseId + ':strict';
  if (unitIds.has(strictId)) out.push(strictId);
  return out;
}

export function collectStaticMemberEdges(
  memberMap: readonly MemberMapEntry[],
  unitIds: ReadonlySet<string>,
): { edges: Map<string, Set<string>>; count: number } {
  const edges = new Map<string, Set<string>>();
  for (const id of unitIds) edges.set(id, new Set());
  let count = 0;
  for (const m of memberMap) {
    const fromIds = expandUnitIds(m.id, unitIds);
    if (fromIds.length === 0) continue;
    for (const dep of m.depends_on ?? []) {
      if (dep === m.id) continue;
      for (const t of expandUnitIds(dep, unitIds)) {
        for (const f of fromIds) {
          if (f !== t && !edges.get(f)!.has(t)) {
            edges.get(f)!.add(t);
            count++;
          }
        }
      }
    }
  }
  return { edges, count };
}

export function projectFileEdgesToUnits(
  units: ReadonlyMap<string, SliceUnit>,
  memberMap: readonly MemberMapEntry[],
  fileHardEdges: ReadonlyMap<string, Set<string>>,
  fileSoftEdges: ReadonlyMap<string, Set<string>>,
): { hardEdges: Map<string, Set<string>>; softEdges: Map<string, Set<string>>; edgeCount: number } {
  const unitIds = new Set(units.keys());
  const { edges: hardEdges, count: memberCount } = collectStaticMemberEdges(memberMap, unitIds);
  const softEdges = new Map<string, Set<string>>();
  for (const id of unitIds) softEdges.set(id, new Set());
  let edgeCount = memberCount;

  const fileToUnit = mapFilesToUnits(units);
  for (const [fromFile, tos] of fileHardEdges) {
    const fromUnit = fileToUnit.get(fromFile);
    if (!fromUnit) continue;
    const bucket = hardEdges.get(fromUnit)!;
    for (const toFile of tos) {
      const toUnit = fileToUnit.get(toFile);
      if (toUnit && toUnit !== fromUnit && !bucket.has(toUnit)) {
        bucket.add(toUnit);
        edgeCount++;
      }
    }
  }
  for (const [fromFile, tos] of fileSoftEdges) {
    const fromUnit = fileToUnit.get(fromFile);
    if (!fromUnit) continue;
    const hardBucket = hardEdges.get(fromUnit)!;
    const softBucket = softEdges.get(fromUnit)!;
    for (const toFile of tos) {
      const toUnit = fileToUnit.get(toFile);
      if (toUnit && toUnit !== fromUnit && !hardBucket.has(toUnit) && !softBucket.has(toUnit)) {
        softBucket.add(toUnit);
        edgeCount++;
      }
    }
  }
  return { hardEdges, softEdges, edgeCount };
}

/** Trunk files and, for exporters that trunk deletes or renames away, their base paths. */
export function mapFilesToUnits(units: ReadonlyMap<string, SliceUnit>): Map<string, string> {
  const fileToUnit = new Map<string, string>();
  for (const [unitId, unit] of units) for (const f of unit.files) fileToUnit.set(f, unitId);
  for (const [unitId, unit] of units) for (const f of unit.deleted_files) if (!fileToUnit.has(f)) fileToUnit.set(f, unitId);
  return fileToUnit;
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

export function orderUnitsWithSoftEdgeBreaking(
  units: ReadonlyMap<string, SliceUnit>,
  hardEdges: ReadonlyMap<string, Set<string>>,
  softEdges: ReadonlyMap<string, Set<string>>,
  cap: number,
): { sccs: string[][]; effectiveEdges: Map<string, Set<string>> } {
  const nodes = [...units.keys()];
  const effectiveEdges = new Map<string, Set<string>>();
  for (const id of nodes) {
    const merged = new Set<string>(hardEdges.get(id) ?? []);
    for (const s of softEdges.get(id) ?? []) merged.add(s);
    effectiveEdges.set(id, merged);
  }
  let rawSccs = tarjanScc(nodes, effectiveEdges);
  let droppedAny = false;
  for (const comp of rawSccs) {
    if (comp.length <= 1) continue;
    const compLines = comp.reduce((sum, id) => sum + (units.get(id)?.source_lines ?? 0), 0);
    const hasStrict = comp.some((id) => Boolean(units.get(id)?.strict));
    const hasNonStrict = comp.some((id) => !units.get(id)?.strict);
    if (compLines <= cap && !(hasStrict && hasNonStrict)) continue;
    const compSet = new Set(comp);
    for (const u of comp) {
      const uHard = hardEdges.get(u);
      const uSoft = softEdges.get(u);
      const uEff = effectiveEdges.get(u);
      if (!uSoft || !uEff) continue;
      for (const v of uSoft) {
        if (compSet.has(v) && !uHard?.has(v) && uEff.delete(v)) {
          droppedAny = true;
        }
      }
    }
  }
  if (droppedAny) rawSccs = tarjanScc(nodes, effectiveEdges);
  return { sccs: topoOrderSccs(rawSccs, effectiveEdges), effectiveEdges };
}

export function orderUnitsWithFolderSplitting(opts: {
  units: Map<string, SliceUnit>;
  autoUnitItems: Map<string, ClassifiedFileLike[]>;
  memberMap: readonly MemberMapEntry[];
  hardEdges: Map<string, Set<string>>;
  softEdges: Map<string, Set<string>>;
  fileHardEdges?: ReadonlyMap<string, Set<string>>;
  fileSoftEdges?: ReadonlyMap<string, Set<string>>;
  cap: number;
}): {
  sccs: string[][];
  effectiveEdges: Map<string, Set<string>>;
  hardEdges: Map<string, Set<string>>;
  softEdges: Map<string, Set<string>>;
} {
  const { units, autoUnitItems, memberMap, fileHardEdges, fileSoftEdges, cap } = opts;
  let curHard = opts.hardEdges;
  let curSoft = opts.softEdges;
  let ordered = orderUnitsWithSoftEdgeBreaking(units, curHard, curSoft, cap);
  if (!fileHardEdges || !fileSoftEdges) return { ...ordered, hardEdges: curHard, softEdges: curSoft };

  while (true) {
    const dirsToSplit: string[] = [];
    for (const comp of ordered.sccs) {
      if (comp.length <= 1) continue;
      const compLines = comp.reduce((sum, id) => sum + (units.get(id)?.source_lines ?? 0), 0);
      const hasStrict = comp.some((id) => Boolean(units.get(id)?.strict));
      const hasNonStrict = comp.some((id) => !units.get(id)?.strict);
      if (compLines <= cap && !(hasStrict && hasNonStrict)) continue;
      for (const id of comp) {
        if (id.startsWith('dir:') && autoUnitItems.has(id)) dirsToSplit.push(id);
      }
    }
    if (dirsToSplit.length === 0) break;

    for (const dirId of dirsToSplit) {
      const items = autoUnitItems.get(dirId);
      autoUnitItems.delete(dirId);
      if (!items || items.length === 0) continue;
      units.delete(dirId);
      const strictSuffix = dirId.endsWith(':strict') ? ':strict' : '';
      const grouped = new Map<string, ClassifiedFileLike[]>();
      for (const cls of items) {
        const fk = 'file:' + cls.entry.path + strictSuffix;
        let arr = grouped.get(fk);
        if (!arr) {
          arr = [];
          grouped.set(fk, arr);
        }
        arr.push(cls);
      }
      for (const [fk, group] of grouped) {
        units.set(fk, buildUnitFromClassified(fk, group, strictSuffix.length > 0));
      }
    }
    const projected = projectFileEdgesToUnits(units, memberMap, fileHardEdges, fileSoftEdges);
    curHard = projected.hardEdges;
    curSoft = projected.softEdges;
    ordered = orderUnitsWithSoftEdgeBreaking(units, curHard, curSoft, cap);
  }
  return { ...ordered, hardEdges: curHard, softEdges: curSoft };
}

export function projectFileToUnitMaps(
  fileHardEdges: ReadonlyMap<string, Set<string>>,
  fileSoftEdges: ReadonlyMap<string, Set<string>>,
  fileToUnit: ReadonlyMap<string, string>,
  hardEdges: Map<string, Set<string>>,
  softEdges: Map<string, Set<string>>,
): void {
  for (const [fromFile, tos] of fileHardEdges) {
    const fromUnit = fileToUnit.get(fromFile);
    if (!fromUnit) continue;
    for (const toFile of tos) {
      const toUnit = fileToUnit.get(toFile);
      if (toUnit && toUnit !== fromUnit) {
        hardEdges.get(fromUnit)!.add(toUnit);
        softEdges.get(fromUnit)!.delete(toUnit);
      }
    }
  }
  for (const [fromFile, tos] of fileSoftEdges) {
    const fromUnit = fileToUnit.get(fromFile);
    if (!fromUnit) continue;
    for (const toFile of tos) {
      const toUnit = fileToUnit.get(toFile);
      if (toUnit && toUnit !== fromUnit && !hardEdges.get(fromUnit)!.has(toUnit)) {
        softEdges.get(fromUnit)!.add(toUnit);
      }
    }
  }
}
