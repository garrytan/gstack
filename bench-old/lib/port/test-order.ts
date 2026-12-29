import { DEFAULT_MAX_BLOB_BYTES, findRustCrateRoots, forEachTextBlobBounded, resolveTsSpecifier, stripCodeComments } from './name-deps';
import { extractTsNamedImports } from './name-deps-match';
import { extractTsExportMap } from './name-deps-symbols';
import { summarizeBaseImports, type BaseImportUse } from './name-deps-removed';
import { extractResolvedImportsFromFile, type FloatingTestMeta } from './test-attach';
import type { GitDiffEntry, SliceFilePart, SliceSpec, TreeEntry } from './types';

const TS_JS_EXT_RE = /\.(?:[cm]?[tj]s|[tj]sx)$/i;

interface SliceIndex {
  landed: Map<string, number>;
  firstTouched: Map<string, number>;
  removed: Map<string, number>;
}

function indexSlices(slices: readonly SliceSpec[]): SliceIndex {
  const idx: SliceIndex = { landed: new Map(), firstTouched: new Map(), removed: new Map() };
  slices.forEach((s, i) => {
    for (const f of s.files) {
      idx.landed.set(f, i);
      if (!idx.firstTouched.has(f)) idx.firstTouched.set(f, i);
    }
    for (const fp of s.file_parts ?? []) {
      if (!idx.firstTouched.has(fp.path)) idx.firstTouched.set(fp.path, i);
      if (fp.part_index === fp.total_parts) idx.landed.set(fp.path, i);
    }
    for (const f of s.deleted_files) idx.removed.set(f, i);
  });
  return idx;
}

interface MovedTestRecord {
  path: string;
  from: number;
  to: number;
  meta: FloatingTestMeta;
}

function isNewAtMovedPath(meta: FloatingTestMeta): boolean {
  return meta.status === 'A' || (meta.status.startsWith('R') && Boolean(meta.oldPath) && meta.oldPath !== meta.path);
}

function isTestOnlySlice(s: SliceSpec): boolean {
  return s.source_lines === 0 && s.members.every((m) => m.startsWith('tests:'));
}

function moveTestFile(slices: SliceSpec[], from: number, to: number, meta: FloatingTestMeta): void {
  const src = slices[from]!;
  const dst = slices[to]!;
  const renamedFrom = meta.status.startsWith('R') && meta.oldPath && meta.oldPath !== meta.path ? meta.oldPath : null;
  if (meta.status === 'D') {
    src.deleted_files = src.deleted_files.filter((f) => f !== meta.path);
    dst.deleted_files = [...new Set([...dst.deleted_files, meta.path])].sort();
  } else {
    src.files = src.files.filter((f) => f !== meta.path);
    dst.files = [...new Set([...dst.files, meta.path])].sort();
    if (renamedFrom) {
      src.deleted_files = src.deleted_files.filter((f) => f !== renamedFrom);
      dst.deleted_files = [...new Set([...dst.deleted_files, renamedFrom])].sort();
    }
  }
  src.excluded_lines = Math.max(0, src.excluded_lines - meta.lines);
  dst.excluded_lines += meta.lines;
}

function reconcileMovedTestMetadata(opts: {
  slices: SliceSpec[];
  moved: readonly MovedTestRecord[];
  wasParityFile: ReadonlySet<string>;
  holder: ReadonlyMap<string, number>;
  floatingTests: ReadonlyMap<string, FloatingTestMeta>;
  trunkImports: ReadonlyMap<string, string[]>;
}): void {
  const { slices, moved, wasParityFile, holder, floatingTests, trunkImports } = opts;
  const finalHolder = new Map<string, number>(holder);
  for (const m of moved) finalHolder.set(m.path, m.to);
  const finalIdx = indexSlices(slices);

  for (const m of moved) {
    const src = slices[m.from]!;
    const dst = slices[m.to]!;
    if (m.meta.status === 'D') {
      src.parity_files = src.parity_files.filter((f) => f !== m.path);
      dst.parity_files = dst.parity_files.filter((f) => f !== m.path);
      continue;
    }
    const isNew = isNewAtMovedPath(m.meta);
    if (wasParityFile.has(m.path)) {
      if (!dst.parity_files.includes(m.path)) {
        dst.parity_files = [...dst.parity_files, m.path].sort();
      }
      if (isTestOnlySlice(src) || (m.to > m.from && isNew)) {
        src.parity_files = src.parity_files.filter((f) => f !== m.path);
      }
      if (isNew) {
        for (let k = 0; k < m.to; k++) {
          if (slices[k]!.parity_files.includes(m.path)) {
            slices[k]!.parity_files = slices[k]!.parity_files.filter((f) => f !== m.path);
          }
        }
      }
    }
  }

  const addDep = (sliceIdx: number, depIdx: number) => {
    if (depIdx < 0 || depIdx >= sliceIdx) return;
    const target = slices[sliceIdx]!;
    const depId = slices[depIdx]!.id;
    if (depId !== target.id && !target.depends_on_slices.includes(depId)) {
      target.depends_on_slices = [...target.depends_on_slices, depId].sort();
    }
  };

  for (const m of moved) {
    if (m.meta.status === 'D') continue;
    for (const dep of trunkImports.get(m.path) ?? []) {
      const depIdx = finalHolder.has(dep) ? finalHolder.get(dep) : finalIdx.landed.get(dep);
      if (depIdx !== undefined && depIdx < m.to) addDep(m.to, depIdx);
    }
    if (isNewAtMovedPath(m.meta)) {
      for (let k = m.to + 1; k < slices.length; k++) {
        if (slices[k]!.parity_files.includes(m.path)) addDep(k, m.to);
      }
    }
    for (const [q, qIdx] of finalHolder) {
      if (qIdx > m.to && trunkImports.get(q)?.includes(m.path)) addDep(qIdx, m.to);
    }
  }

  const dirtyTestOnly = new Set<number>();
  for (const m of moved) {
    if (isTestOnlySlice(slices[m.from]!)) dirtyTestOnly.add(m.from);
    if (isTestOnlySlice(slices[m.to]!)) dirtyTestOnly.add(m.to);
  }
  for (const i of dirtyTestOnly) {
    const s = slices[i]!;
    const deps = new Set<string>();
    for (const f of s.files) {
      for (const dep of trunkImports.get(f) ?? []) {
        const depIdx = finalHolder.has(dep) ? finalHolder.get(dep) : finalIdx.landed.get(dep);
        if (depIdx !== undefined && depIdx < i) deps.add(slices[depIdx]!.id);
      }
    }
    for (const pf of s.parity_files) {
      const meta = floatingTests.get(pf);
      const ownerIdx = finalHolder.get(pf);
      if (meta && isNewAtMovedPath(meta) && ownerIdx !== undefined && ownerIdx < i) {
        deps.add(slices[ownerIdx]!.id);
      }
    }
    s.depends_on_slices = [...deps].sort();
  }

  const indexById = new Map(slices.map((s, i) => [s.id, i]));
  for (let i = 0; i < slices.length; i++) {
    const s = slices[i]!;
    s.depends_on_slices = [...new Set(s.depends_on_slices.filter((d) => {
      const di = indexById.get(d);
      return di !== undefined && di < i;
    }))].sort();
  }
}

interface FloatingTestImports {
  trunkImports: Map<string, string[]>;
  trunkPairs: Map<string, Set<string>>;
  baseUses: Map<string, BaseImportUse[]>;
  /** Helper -> the tests and helpers that imported, at base, an export this helper no longer has. */
  droppedBy: Map<string, string[]>;
}

function readFloatingTestImports(opts: {
  repoRoot: string;
  floatingTests: ReadonlyMap<string, FloatingTestMeta>;
  holder: ReadonlyMap<string, number>;
  trunkTree: ReadonlyMap<string, TreeEntry>;
  treePaths: ReadonlySet<string>;
  basePaths: ReadonlySet<string>;
  readBase: boolean;
}): FloatingTestImports {
  const { repoRoot, floatingTests, holder, trunkTree, treePaths, basePaths, readBase } = opts;
  const trunkPathsByOid = new Map<string, string[]>();
  const basePathByOid = new Map<string, string[]>();
  const push = (map: Map<string, string[]>, oid: string, p: string) => map.set(oid, [...(map.get(oid) ?? []), p]);
  for (const [p, meta] of floatingTests) {
    if (!holder.has(p)) continue;
    const entry = trunkTree.get(p);
    if (meta.status !== 'D' && entry?.type === 'blob') push(trunkPathsByOid, entry.oid, p);
    if (readBase && meta.oldOid && !/^0+$/.test(meta.oldOid) && TS_JS_EXT_RE.test(meta.oldPath ?? p)) push(basePathByOid, meta.oldOid, p);
  }
  const crateRoots = findRustCrateRoots(treePaths);
  const trunkImports = new Map<string, string[]>();
  const trunkPairs = new Map<string, Set<string>>();
  const trunkExports = new Map<string, Set<string>>();
  forEachTextBlobBounded(repoRoot, [...trunkPathsByOid.keys()], DEFAULT_MAX_BLOB_BYTES, (oid, raw) => {
    for (const p of trunkPathsByOid.get(oid) ?? []) {
      trunkImports.set(p, extractResolvedImportsFromFile(p, raw, treePaths, crateRoots));
      if (!readBase || !TS_JS_EXT_RE.test(p)) continue;
      const clean = stripCodeComments(raw, 'ts');
      const pairs = new Set<string>();
      for (const imp of extractTsNamedImports(clean)) {
        const t = resolveTsSpecifier(p, imp.specifier, treePaths);
        for (const b of imp.bindings) pairs.add(t + '\0' + b.imported);
        if (imp.isDefault) pairs.add(t + '\0default');
      }
      trunkPairs.set(p, pairs);
      if (floatingTests.get(p)!.status !== 'A') trunkExports.set(p, new Set(extractTsExportMap(clean).keys()));
    }
  });
  const baseUses = new Map<string, BaseImportUse[]>();
  const baseExports = new Map<string, Set<string>>();
  forEachTextBlobBounded(repoRoot, [...basePathByOid.keys()], DEFAULT_MAX_BLOB_BYTES, (oid, raw) => {
    const clean = stripCodeComments(raw, 'ts');
    const uses = summarizeBaseImports(clean);
    const exported = new Set(extractTsExportMap(clean).keys());
    for (const p of basePathByOid.get(oid) ?? []) {
      baseUses.set(p, uses);
      baseExports.set(p, exported);
    }
  });

  const droppedBy = new Map<string, string[]>();
  for (const [importer, uses] of baseUses) {
    const meta = floatingTests.get(importer)!;
    const importerBase = meta.status.startsWith('R') && meta.oldPath ? meta.oldPath : importer;
    for (const use of uses) {
      const helper = resolveTsSpecifier(importerBase, use.specifier, basePaths);
      if (!helper || helper === importer || !holder.has(helper) || !baseExports.has(helper)) continue;
      const kept = trunkExports.get(helper);
      const stillImported = trunkPairs.get(importer);
      const dropped = [...use.names].some((n) => baseExports.get(helper)!.has(n) && !kept?.has(n) && !stillImported?.has(helper + '\0' + n));
      if (dropped) droppedBy.set(helper, [...(droppedBy.get(helper) ?? []), importer]);
    }
  }
  return { trunkImports, trunkPairs, baseUses, droppedBy };
}

/**
 * Keeps changed tests and test helpers compilable at every slice boundary: a test or helper lands no earlier than
 * the newly added source files it imports (directly or through another helper), and no later than the slice where
 * an export or file it imported at base goes away.
 */
export function enforceTestImportOrder(opts: {
  repoRoot: string;
  slices: SliceSpec[];
  floatingTests: ReadonlyMap<string, FloatingTestMeta>;
  diffEntries: readonly GitDiffEntry[];
  trunkTree: ReadonlyMap<string, TreeEntry>;
  removedNamesByFile?: ReadonlyMap<string, ReadonlySet<string>>;
  buildCut: (present: string[], deleted: string[], parts?: readonly SliceFilePart[]) => string[];
}): void {
  const { repoRoot, slices, floatingTests, diffEntries, trunkTree, removedNamesByFile, buildCut } = opts;
  if (floatingTests.size === 0 || slices.length < 2) return;
  const idx = indexSlices(slices);
  const treePaths = new Set(trunkTree.keys());
  const basePaths = new Set(treePaths);
  const newSources = new Set<string>();
  const goneSources = new Set<string>();
  for (const e of diffEntries) {
    if (floatingTests.has(e.path)) continue;
    if (e.status === 'A' && idx.landed.has(e.path)) newSources.add(e.path);
    const gone = e.status === 'D' ? e.path : e.status.startsWith('R') && e.oldPath !== e.path ? e.oldPath : undefined;
    if (gone) {
      basePaths.add(gone);
      if (idx.removed.has(gone)) goneSources.add(gone);
    }
  }
  const wantCeilings = goneSources.size > 0 || (removedNamesByFile?.size ?? 0) > 0;

  const holder = new Map<string, number>();
  for (const [p, meta] of floatingTests) {
    const at = meta.status === 'D' ? idx.removed.get(p) : idx.landed.get(p);
    if (at !== undefined) holder.set(p, at);
  }
  const readBase = wantCeilings || [...floatingTests].some(([p, m]) => m.status !== 'A' && TS_JS_EXT_RE.test(p));
  const { trunkImports, trunkPairs, baseUses, droppedBy } = readFloatingTestImports({ repoRoot, floatingTests, holder, trunkTree, treePaths, basePaths, readBase });

  // Floors can be mutual (a test imports a helper that in turn waits for that test), so solve them to a fixed point.
  const floors = new Map<string, number>();
  const floorVia = (other: string) => Math.max(holder.get(other)!, floors.get(other) ?? -1);
  for (let changed = true; changed; ) {
    changed = false;
    for (const p of holder.keys()) {
      let floor = floors.get(p) ?? -1;
      if (floatingTests.get(p)!.status !== 'D') {
        for (const dep of trunkImports.get(p) ?? []) {
          if (newSources.has(dep)) floor = Math.max(floor, idx.landed.get(dep)!);
          else if (dep !== p && holder.has(dep) && floatingTests.get(dep)?.status !== 'D') floor = Math.max(floor, floorVia(dep));
        }
      }
      for (const importer of droppedBy.get(p) ?? []) floor = Math.max(floor, floorVia(importer));
      if (floor > (floors.get(p) ?? -1)) {
        floors.set(p, floor);
        changed = true;
      }
    }
  }

  const ceilingOf = (p: string, meta: FloatingTestMeta): number => {
    const basePath = meta.status.startsWith('R') && meta.oldPath ? meta.oldPath : p;
    const stillImported = trunkPairs.get(p);
    let ceiling = Number.POSITIVE_INFINITY;
    for (const use of baseUses.get(p) ?? []) {
      const target = resolveTsSpecifier(basePath, use.specifier, basePaths);
      if (!target) continue;
      if (goneSources.has(target)) {
        ceiling = Math.min(ceiling, idx.removed.get(target)!);
        continue;
      }
      const removed = removedNamesByFile?.get(target);
      const at = idx.firstTouched.get(target);
      if (!removed || at === undefined) continue;
      if ([...use.names].some((n) => removed.has(n) && !stillImported?.has(target + '\0' + n))) ceiling = Math.min(ceiling, at);
    }
    return ceiling;
  };

  const wasParityFile = new Set<string>();
  for (const s of slices) {
    for (const pf of s.parity_files) wasParityFile.add(pf);
  }
  const dirty = new Set<number>();
  const moved: MovedTestRecord[] = [];
  for (const [p, at] of [...holder].sort((a, b) => a[0].localeCompare(b[0]))) {
    const meta = floatingTests.get(p)!;
    const floor = floors.get(p) ?? -1;
    const ceiling = wantCeilings ? ceilingOf(p, meta) : Number.POSITIVE_INFINITY;
    const to = floor > at ? floor : ceiling < at ? Math.max(ceiling, floor) : at;
    if (to === at) continue;
    moveTestFile(slices, at, to, meta);
    moved.push({ path: p, from: at, to, meta });
    dirty.add(at);
    dirty.add(to);
  }
  if (dirty.size === 0) return;
  reconcileMovedTestMetadata({ slices, moved, wasParityFile, holder, floatingTests, trunkImports });
  for (const i of dirty) slices[i]!.cut_commands = buildCut(slices[i]!.files, slices[i]!.deleted_files, slices[i]!.file_parts);

  const kept = slices.filter((s) => s.files.length + s.deleted_files.length + (s.file_parts?.length ?? 0) > 0);
  if (kept.length === slices.length) return;
  const renamed = new Map<string, string>();
  kept.forEach((s, i) => {
    const id = 'slice-' + String(i + 1).padStart(2, '0');
    renamed.set(s.id, id);
    s.index = i + 1;
    s.id = id;
  });
  for (const s of kept) s.depends_on_slices = [...new Set(s.depends_on_slices.flatMap((d) => (renamed.has(d) ? [renamed.get(d)!] : [])))].sort();
  slices.splice(0, slices.length, ...kept);
}
