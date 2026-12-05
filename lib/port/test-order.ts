import { DEFAULT_MAX_BLOB_BYTES, findRustCrateRoots, forEachTextBlobBounded, resolveTsSpecifier, stripCodeComments } from './name-deps';
import { extractTsNamedImports } from './name-deps-match';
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
  const wantFloors = newSources.size > 0;
  const wantCeilings = goneSources.size > 0 || (removedNamesByFile?.size ?? 0) > 0;
  if (!wantFloors && !wantCeilings) return;

  const holder = new Map<string, number>();
  for (const [p, meta] of floatingTests) {
    const at = meta.status === 'D' ? idx.removed.get(p) : idx.landed.get(p);
    if (at !== undefined) holder.set(p, at);
  }
  const trunkPathsByOid = new Map<string, string[]>();
  const basePathByOid = new Map<string, string[]>();
  const push = (map: Map<string, string[]>, oid: string, p: string) => map.set(oid, [...(map.get(oid) ?? []), p]);
  for (const [p, meta] of floatingTests) {
    if (!holder.has(p)) continue;
    const entry = trunkTree.get(p);
    if (meta.status !== 'D' && entry?.type === 'blob') push(trunkPathsByOid, entry.oid, p);
    if (wantCeilings && meta.oldOid && !/^0+$/.test(meta.oldOid) && TS_JS_EXT_RE.test(meta.oldPath ?? p)) push(basePathByOid, meta.oldOid, p);
  }
  const crateRoots = findRustCrateRoots(treePaths);
  const trunkImports = new Map<string, string[]>();
  const trunkPairs = new Map<string, Set<string>>();
  forEachTextBlobBounded(repoRoot, [...trunkPathsByOid.keys()], DEFAULT_MAX_BLOB_BYTES, (oid, raw) => {
    for (const p of trunkPathsByOid.get(oid) ?? []) {
      trunkImports.set(p, extractResolvedImportsFromFile(p, raw, treePaths, crateRoots));
      if (!wantCeilings || !TS_JS_EXT_RE.test(p)) continue;
      const pairs = new Set<string>();
      for (const imp of extractTsNamedImports(stripCodeComments(raw, 'ts'))) {
        const t = resolveTsSpecifier(p, imp.specifier, treePaths);
        for (const b of imp.bindings) pairs.add(t + '\0' + b.imported);
        if (imp.isDefault) pairs.add(t + '\0default');
      }
      trunkPairs.set(p, pairs);
    }
  });
  const baseUses = new Map<string, BaseImportUse[]>();
  forEachTextBlobBounded(repoRoot, [...basePathByOid.keys()], DEFAULT_MAX_BLOB_BYTES, (oid, raw) => {
    const uses = summarizeBaseImports(stripCodeComments(raw, 'ts'));
    for (const p of basePathByOid.get(oid) ?? []) baseUses.set(p, uses);
  });

  const floorMemo = new Map<string, number>();
  const floorOf = (p: string, trail: Set<string>): number => {
    const memo = floorMemo.get(p);
    if (memo !== undefined) return memo;
    if (trail.has(p)) return -1;
    trail.add(p);
    let floor = -1;
    for (const dep of trunkImports.get(p) ?? []) {
      if (newSources.has(dep)) floor = Math.max(floor, idx.landed.get(dep)!);
      else if (holder.has(dep) && floatingTests.get(dep)?.status !== 'D') floor = Math.max(floor, holder.get(dep)!, floorOf(dep, trail));
    }
    trail.delete(p);
    floorMemo.set(p, floor);
    return floor;
  };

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

  const dirty = new Set<number>();
  for (const [p, at] of [...holder].sort((a, b) => a[0].localeCompare(b[0]))) {
    const meta = floatingTests.get(p)!;
    const floor = wantFloors && meta.status !== 'D' ? floorOf(p, new Set()) : -1;
    const ceiling = wantCeilings ? ceilingOf(p, meta) : Number.POSITIVE_INFINITY;
    const to = floor > at ? floor : ceiling < at ? Math.max(ceiling, floor) : at;
    if (to === at) continue;
    moveTestFile(slices, at, to, meta);
    dirty.add(at);
    dirty.add(to);
  }
  if (dirty.size === 0) return;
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
