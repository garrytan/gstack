import * as path from 'node:path';
import { matchesAnyGlob } from './git';
import {
  extractRustUsePaths,
  findRustCrateRoots,
  readTextBlobsBounded,
  resolveRustUseTarget,
  resolveTsSpecifier,
  stripCodeComments,
  type RustCrateRoot,
} from './name-deps';
import { findBestStemTarget, markTargetStemCovered } from './test-attach-stems';
import type { SliceFilePart, TreeEntry } from './types';

const TS_JS_EXT_RE = /\.(?:[cm]?[tj]s|[tj]sx)$/i;
const RUST_EXT_RE = /\.rs$/i;
const PYTHON_EXT_RE = /\.py$/i;

export interface TestAttachmentTarget {
  id: string;
  sourceFiles: readonly string[];
  explicitParityFiles: readonly string[];
  explicitCoveredSources?: readonly string[];
  alreadyIncludedFiles?: readonly string[];
}

export interface TestAssociationResult {
  targetParityFiles: Map<string, string[]>;
  targetAttachedFiles: Map<string, string[]>;
  targetUncoveredSources: Map<string, string[]>;
  unattachedFiles: string[];
  resolvedImportsByTest: Map<string, string[]>;
}

function extractTsSpecifiers(cleanSource: string): string[] {
  const specs = new Set<string>();
  const importRe = /(?:^|[;\n])\s*import\s+(?:type\s+)?[^;=()]+?\s+from\s+['"]([^'"]+)['"]/gm;
  for (const m of cleanSource.matchAll(importRe)) specs.add(m[1]!);
  const exportRe = /(?:^|[;\n])\s*export\s+(?:type\s+)?(?:\{[^;=()]*\}|\*(?:\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)?)\s+from\s+['"]([^'"]+)['"]/gm;
  for (const m of cleanSource.matchAll(exportRe)) specs.add(m[1]!);
  const sideEffectRe = /(?:^|[;\n])\s*import\s+['"]([^'"]+)['"]/gm;
  for (const m of cleanSource.matchAll(sideEffectRe)) specs.add(m[1]!);
  const callRe = /\b(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/gm;
  for (const m of cleanSource.matchAll(callRe)) specs.add(m[1]!);
  return [...specs];
}

function resolvePythonImport(
  fromFile: string,
  dots: string,
  modulePart: string,
  importedNames: readonly string[],
  treePaths: ReadonlySet<string>,
): string[] {
  const found = new Set<string>();
  const tryBase = (base: string) => {
    const norm = base.replace(/^\.\//, '').replace(/\/+$/, '');
    if (!norm || norm.startsWith('..')) return;
    if (treePaths.has(`${norm}.py`)) found.add(`${norm}.py`);
    if (treePaths.has(`${norm}/__init__.py`)) found.add(`${norm}/__init__.py`);
    for (const name of importedNames) {
      if (treePaths.has(`${norm}/${name}.py`)) found.add(`${norm}/${name}.py`);
    }
  };

  const modRel = modulePart ? modulePart.split('.').filter(Boolean).join('/') : '';
  if (dots.length > 0) {
    let dir = path.posix.dirname(fromFile.replace(/\\/g, '/'));
    for (let i = 1; i < dots.length; i++) dir = path.posix.dirname(dir);
    const base = dir === '.' ? modRel : modRel ? `${dir}/${modRel}` : dir;
    if (base) tryBase(base);
    else {
      for (const name of importedNames) tryBase(dir === '.' ? name : `${dir}/${name}`);
    }
  } else if (modRel) {
    tryBase(modRel);
    tryBase(`src/${modRel}`);
  }
  return [...found];
}

function parsePyImportNames(raw: string): string[] {
  return raw
    .replace(/[()]/g, '')
    .split(',')
    .map((s) => s.trim().split(/\s+as\s+/)[0]!.trim())
    .filter((s) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s));
}

function extractPythonResolvedImports(
  fromFile: string,
  cleanSource: string,
  treePaths: ReadonlySet<string>,
): string[] {
  const out = new Set<string>();
  const fromRe = /^\s*from\s+(\.+)([A-Za-z0-9_.]*)\s+import\s+(?:\(([^)]*)\)|([^\n#]+))/gm;
  for (const m of cleanSource.matchAll(fromRe)) {
    const names = parsePyImportNames(m[3] ?? m[4] ?? '');
    for (const f of resolvePythonImport(fromFile, m[1]!, m[2]!, names, treePaths)) out.add(f);
  }
  const absFromRe = /^\s*from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\s+(?:\(([^)]*)\)|([^\n#]+))/gm;
  for (const m of cleanSource.matchAll(absFromRe)) {
    const names = parsePyImportNames(m[2] ?? m[3] ?? '');
    for (const f of resolvePythonImport(fromFile, '', m[1]!, names, treePaths)) out.add(f);
  }
  const impRe = /^\s*import\s+([A-Za-z_][A-Za-z0-9_.,\s]+)/gm;
  for (const m of cleanSource.matchAll(impRe)) {
    for (const part of m[1]!.split(',')) {
      const mod = part.trim().split(/\s+as\s+/)[0]!.trim();
      if (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(mod)) {
        for (const f of resolvePythonImport(fromFile, '', mod, [], treePaths)) out.add(f);
      }
    }
  }
  return [...out];
}

export function extractResolvedImportsFromFile(
  filePath: string,
  content: string,
  treePaths: ReadonlySet<string>,
  crateRoots: readonly RustCrateRoot[],
): string[] {
  const out = new Set<string>();
  if (TS_JS_EXT_RE.test(filePath)) {
    const clean = stripCodeComments(content, 'ts');
    for (const spec of extractTsSpecifiers(clean)) {
      const resolved = resolveTsSpecifier(filePath, spec, treePaths);
      if (resolved && resolved !== filePath) out.add(resolved);
    }
  } else if (RUST_EXT_RE.test(filePath)) {
    const clean = stripCodeComments(content, 'rust');
    for (const target of extractRustUsePaths(clean)) {
      for (const hit of resolveRustUseTarget(filePath, target, treePaths, crateRoots)) {
        if (hit.file !== filePath) out.add(hit.file);
      }
    }
    const attrPathRe = /#\[path\s*=\s*"([^"]+)"\]/gm;
    for (const m of clean.matchAll(attrPathRe)) {
      const dir = path.posix.dirname(filePath);
      const joined = path.posix.normalize(dir === '.' ? m[1]! : `${dir}/${m[1]!}`).replace(/^\.\//, '');
      if (treePaths.has(joined) && joined !== filePath) out.add(joined);
    }
  } else if (PYTHON_EXT_RE.test(filePath)) {
    const clean = stripCodeComments(content, 'python');
    for (const f of extractPythonResolvedImports(filePath, clean, treePaths)) {
      if (f !== filePath) out.add(f);
    }
  }
  return [...out].sort();
}

function applyTier2StaticImports(ctx: {
  repoRoot: string;
  treeEntries: ReadonlyMap<string, TreeEntry>;
  targets: readonly TestAttachmentTarget[];
  allCandidates: readonly string[];
  sourceToTargetIndices: ReadonlyMap<string, number[]>;
  floatingSet: ReadonlySet<string>;
  existingBase: ReadonlySet<string>;
  hasBaseInfo: boolean;
  claimedFloating: Map<string, string>;
  targetAttachedSets: Map<string, Set<string>>;
  targetParitySets: Map<string, Set<string>>;
  coveredSourcesByTarget: Map<string, Set<string>>;
  tier3BaseCoveredByTarget: Map<string, Set<string>>;
  isParityMatch: (p: string) => boolean;
}): Map<string, string[]> {
  const { repoRoot, treeEntries, targets, allCandidates, sourceToTargetIndices, floatingSet, existingBase, hasBaseInfo, claimedFloating } = ctx;
  const oids: string[] = [];
  for (const tf of allCandidates) {
    const entry = treeEntries.get(tf);
    if (entry && entry.type === 'blob') oids.push(entry.oid);
  }
  const blobs = readTextBlobsBounded(repoRoot, oids);
  const treePaths = new Set(treeEntries.keys());
  const crateRoots = findRustCrateRoots(treePaths);
  const resolvedImportsByTest = new Map<string, string[]>();
  for (const tf of allCandidates) {
    const entry = treeEntries.get(tf);
    const body = entry ? blobs.get(entry.oid) : undefined;
    if (body === undefined) continue;
    const imported = extractResolvedImportsFromFile(tf, body, treePaths, crateRoots);
    if (imported.length > 0) resolvedImportsByTest.set(tf, imported);
    const matchedIndices = [...new Set(imported.flatMap((src) => sourceToTargetIndices.get(src) ?? []))].sort((a, b) => a - b);
    if (matchedIndices.length === 0) continue;

    const isExistingBaseTest = hasBaseInfo ? existingBase.has(tf) : !floatingSet.has(tf);
    const markImportCovered = (targetIdx: number) => {
      const target = targets[targetIdx]!;
      const cov = ctx.coveredSourcesByTarget.get(target.id)!;
      const baseCov = ctx.tier3BaseCoveredByTarget.get(target.id)!;
      for (const src of imported) {
        if (sourceToTargetIndices.get(src)?.includes(targetIdx)) {
          cov.add(src);
          if (isExistingBaseTest) baseCov.add(src);
        }
      }
    };
    if (floatingSet.has(tf)) {
      if (!claimedFloating.has(tf)) {
        const ownerIdx = matchedIndices[matchedIndices.length - 1]!;
        const owner = targets[ownerIdx]!;
        claimedFloating.set(tf, owner.id);
        ctx.targetAttachedSets.get(owner.id)!.add(tf);
        if (ctx.isParityMatch(tf)) {
          ctx.targetParitySets.get(owner.id)!.add(tf);
          markImportCovered(ownerIdx);
        }
      }
      if (existingBase.has(tf) && ctx.isParityMatch(tf)) {
        for (const idx of matchedIndices) {
          ctx.targetParitySets.get(targets[idx]!.id)!.add(tf);
          markImportCovered(idx);
        }
      }
    } else if (ctx.isParityMatch(tf)) {
      for (const idx of matchedIndices) {
        ctx.targetParitySets.get(targets[idx]!.id)!.add(tf);
        markImportCovered(idx);
      }
    }
  }
  return resolvedImportsByTest;
}

function applyTier3StemFallback(ctx: {
  targets: readonly TestAttachmentTarget[];
  allCandidates: readonly string[];
  floatingSet: ReadonlySet<string>;
  existingBase: ReadonlySet<string>;
  hasBaseInfo: boolean;
  claimedFloating: Map<string, string>;
  ciParityGlobs: readonly string[];
  targetAttachedSets: Map<string, Set<string>>;
  targetParitySets: Map<string, Set<string>>;
  tier3BaseCoveredByTarget: Map<string, Set<string>>;
  isParityMatch: (p: string) => boolean;
  markStemCovered: (t: TestAttachmentTarget, tf: string) => void;
}): string[] {
  const { targets, allCandidates, floatingSet, existingBase, hasBaseInfo, claimedFloating, ciParityGlobs } = ctx;
  const unclaimedFloating = [...floatingSet].filter((tf) => !claimedFloating.has(tf)).sort();
  const stillUnattached: string[] = [];
  for (const tf of unclaimedFloating) {
    const matched = findBestStemTarget(tf, targets);
    if (matched && matched.score >= 35) {
      const owner = targets[matched.index]!;
      claimedFloating.set(tf, owner.id);
      ctx.targetAttachedSets.get(owner.id)!.add(tf);
      if (ctx.isParityMatch(tf)) {
        ctx.targetParitySets.get(owner.id)!.add(tf);
        ctx.markStemCovered(owner, tf);
      }
    } else {
      stillUnattached.push(tf);
    }
  }
  if (ciParityGlobs.length > 0) {
    // Always evaluate pre-existing base parity tests so newly added dummy tests never shadow them.
    const baseParity = allCandidates.filter(
      (tf) =>
        matchesAnyGlob(tf, ciParityGlobs) &&
        (hasBaseInfo ? existingBase.has(tf) : !floatingSet.has(tf)),
    );
    for (const t of targets) {
      if (t.sourceFiles.length === 0) continue;
      const baseCov = ctx.tier3BaseCoveredByTarget.get(t.id)!;
      const uncovered = t.sourceFiles.filter((sf) => !baseCov.has(sf));
      if (uncovered.length === 0) continue;
      const uncoveredTarget: TestAttachmentTarget = { ...t, sourceFiles: uncovered };
      for (const tf of baseParity) {
        const best = findBestStemTarget(tf, [uncoveredTarget]);
        if (best && best.score >= 45) {
          ctx.targetParitySets.get(t.id)!.add(tf);
          ctx.markStemCovered(t, tf);
        }
      }
    }
  }
  return stillUnattached;
}

export function associateTestsToTargets(opts: {
  repoRoot: string;
  treeEntries: ReadonlyMap<string, TreeEntry>;
  targets: readonly TestAttachmentTarget[];
  ciParityGlobs: readonly string[];
  candidateTestFiles: readonly string[];
  floatingChangedTestFiles?: ReadonlySet<string>;
  existingInBaseFiles?: ReadonlySet<string>;
}): TestAssociationResult {
  const { repoRoot, treeEntries, targets, ciParityGlobs } = opts;
  const floatingSet = opts.floatingChangedTestFiles ?? new Set<string>();
  const hasBaseInfo = opts.existingInBaseFiles !== undefined;
  const existingBase = opts.existingInBaseFiles ?? new Set<string>();

  const targetParitySets = new Map<string, Set<string>>();
  const targetAttachedSets = new Map<string, Set<string>>();
  for (const t of targets) {
    targetParitySets.set(t.id, new Set());
    targetAttachedSets.set(t.id, new Set());
  }

  const isParityMatch = (p: string) => ciParityGlobs.length > 0 && matchesAnyGlob(p, ciParityGlobs);
  const claimedFloating = new Map<string, string>();
  const coveredSourcesByTarget = new Map<string, Set<string>>();
  const tier3BaseCoveredByTarget = new Map<string, Set<string>>();
  for (const t of targets) {
    const cov = new Set<string>();
    if (t.explicitCoveredSources) {
      for (const sf of t.explicitCoveredSources) cov.add(sf);
    } else if (t.explicitParityFiles.length > 0) {
      for (const sf of t.sourceFiles) cov.add(sf);
    }
    coveredSourcesByTarget.set(t.id, cov);
    tier3BaseCoveredByTarget.set(t.id, new Set(cov));
  }

  const markStemCovered = (t: TestAttachmentTarget, tf: string) =>
    markTargetStemCovered(t, tf, coveredSourcesByTarget.get(t.id)!);

  // Tier 1: explicit member.parity_files (claim new floating files on first requiring target)
  // and already-included slice files. Newly added PR tests never suppress Tier-3 base parity tests.
  for (const t of targets) {
    const pSet = targetParitySets.get(t.id)!;
    for (const pf of t.explicitParityFiles) {
      pSet.add(pf);
      if (floatingSet.has(pf) && !claimedFloating.has(pf)) {
        claimedFloating.set(pf, t.id);
        targetAttachedSets.get(t.id)!.add(pf);
      }
    }
    for (const f of t.alreadyIncludedFiles ?? []) {
      if (treeEntries.has(f) && ciParityGlobs.length > 0 && matchesAnyGlob(f, ciParityGlobs)) {
        pSet.add(f);
        markStemCovered(t, f);
      }
    }
  }

  const sourceToTargetIndices = new Map<string, number[]>();
  targets.forEach((t, i) => {
    for (const sf of t.sourceFiles) {
      const list = sourceToTargetIndices.get(sf) ?? [];
      list.push(i);
      sourceToTargetIndices.set(sf, list);
    }
  });

  const allCandidates = [...new Set([...opts.candidateTestFiles, ...floatingSet])].sort();
  const resolvedImportsByTest = applyTier2StaticImports({
    repoRoot,
    treeEntries,
    targets,
    allCandidates,
    sourceToTargetIndices,
    floatingSet,
    existingBase,
    hasBaseInfo,
    claimedFloating,
    targetAttachedSets,
    targetParitySets,
    coveredSourcesByTarget,
    tier3BaseCoveredByTarget,
    isParityMatch,
  });

  const stillUnattached = applyTier3StemFallback({
    targets,
    allCandidates,
    floatingSet,
    existingBase,
    hasBaseInfo,
    claimedFloating,
    ciParityGlobs,
    targetAttachedSets,
    targetParitySets,
    tier3BaseCoveredByTarget,
    isParityMatch,
    markStemCovered,
  });

  const targetParityFiles = new Map<string, string[]>();
  const targetAttachedFiles = new Map<string, string[]>();
  const targetUncoveredSources = new Map<string, string[]>();
  for (const t of targets) {
    targetParityFiles.set(t.id, [...targetParitySets.get(t.id)!].sort());
    targetAttachedFiles.set(t.id, [...targetAttachedSets.get(t.id)!].sort());
    const cov = coveredSourcesByTarget.get(t.id)!;
    targetUncoveredSources.set(t.id, t.sourceFiles.filter((sf) => !cov.has(sf)).sort());
  }
  return {
    targetParityFiles,
    targetAttachedFiles,
    targetUncoveredSources,
    unattachedFiles: stillUnattached.sort(),
    resolvedImportsByTest,
  };
}

export interface FloatingTestMeta {
  path: string;
  oldPath?: string;
  oldOid?: string;
  status: string;
  lines: number;
}

function buildUnattachedTestChunks(
  remaining: readonly string[],
  floatingTests: ReadonlyMap<string, FloatingTestMeta>,
  cap: number,
  ciGlobs: readonly string[],
  cutMode: 'base_ancestor_of_trunk' | 'diverged_3way',
  buildCut: (present: string[], deleted: string[]) => string[],
  startSliceCount: number,
): Array<{
  index: number;
  id: string;
  members: string[];
  files: string[];
  deleted_files: string[];
  source_lines: number;
  excluded_lines: number;
  strict: boolean;
  strict_reasons: string[];
  depends_on_slices: string[];
  parity_files: string[];
  cut_mode: 'base_ancestor_of_trunk' | 'diverged_3way';
  cut_commands: string[];
}> {
  const chunks: Array<{ files: string[]; deleted: string[]; lines: number }> = [];
  let cur = { files: [] as string[], deleted: [] as string[], lines: 0 };
  for (const p of remaining) {
    const meta = floatingTests.get(p);
    const l = meta?.lines ?? 0;
    const isDel = meta?.status === 'D';
    if ((cur.files.length > 0 || cur.deleted.length > 0) && cur.lines + l > cap) {
      chunks.push(cur);
      cur = { files: [], deleted: [], lines: 0 };
    }
    if (isDel) {
      cur.deleted.push(p);
    } else {
      cur.files.push(p);
      if (meta?.status.startsWith('R') && meta.oldPath && meta.oldPath !== meta.path) {
        cur.deleted.push(meta.oldPath);
      }
    }
    cur.lines += l;
  }
  if (cur.files.length > 0 || cur.deleted.length > 0) chunks.push(cur);

  return chunks.map((chunk, i) => {
    const idx = startSliceCount + i + 1;
    const id = 'slice-' + String(idx).padStart(2, '0');
    const present = [...new Set(chunk.files)].sort();
    const deleted = [...new Set(chunk.deleted)].sort();
    const parity = ciGlobs.length > 0 ? present.filter((f) => matchesAnyGlob(f, ciGlobs)) : [];
    return {
      index: idx,
      id,
      members: [chunks.length === 1 ? 'tests:unattached' : 'tests:unattached-' + String(i + 1).padStart(2, '0')],
      files: present,
      deleted_files: deleted,
      source_lines: 0,
      excluded_lines: chunk.lines,
      strict: false,
      strict_reasons: [],
      depends_on_slices: [],
      parity_files: parity,
      cut_mode: cutMode,
      cut_commands: buildCut(present, deleted),
    };
  });
}

interface MutableSliceLike {
  index: number;
  id: string;
  members: string[];
  files: string[];
  file_parts?: SliceFilePart[];
  deleted_files: string[];
  source_lines: number;
  excluded_lines: number;
  strict: boolean;
  strict_reasons: string[];
  depends_on_slices: string[];
  parity_files: string[];
  cut_mode: 'base_ancestor_of_trunk' | 'diverged_3way';
  cut_commands: string[];
}

function pullImportedTestHelpers(opts: {
  repoRoot: string;
  slices: MutableSliceLike[];
  floatingTests: ReadonlyMap<string, FloatingTestMeta>;
  floatingPresent: ReadonlySet<string>;
  ownerIdxByFloating: Map<string, number>;
  unattachedSet: Set<string>;
  resolvedImportsByTest: Map<string, string[]>;
  testGlobs?: readonly string[];
  ciGlobs: readonly string[];
  trunkTree: ReadonlyMap<string, TreeEntry>;
  buildCut: (present: string[], deleted: string[], parts?: readonly SliceFilePart[]) => string[];
}): void {
  const { repoRoot, slices, floatingTests, floatingPresent, ownerIdxByFloating, unattachedSet, resolvedImportsByTest, testGlobs, ciGlobs, trunkTree, buildCut } = opts;
  if (floatingPresent.size === 0 || slices.length === 0) return;

  const treePaths = new Set(trunkTree.keys());
  const crateRoots = findRustCrateRoots(treePaths);
  const scanned = new Set<string>(resolvedImportsByTest.keys());
  const isHelperOrTest = (p: string) =>
    floatingPresent.has(p) || matchesAnyGlob(p, testGlobs) || matchesAnyGlob(p, ciGlobs);

  const ensureScanned = (files: readonly string[]) => {
    const missing: string[] = [];
    const oids: string[] = [];
    for (const f of files) {
      if (scanned.has(f)) continue;
      scanned.add(f);
      const entry = trunkTree.get(f);
      if (entry && entry.type === 'blob') {
        missing.push(f);
        oids.push(entry.oid);
      }
    }
    if (oids.length === 0) return;
    const blobs = readTextBlobsBounded(repoRoot, oids);
    for (const f of missing) {
      const entry = trunkTree.get(f);
      const body = entry ? blobs.get(entry.oid) : undefined;
      if (body === undefined) continue;
      const imps = extractResolvedImportsFromFile(f, body, treePaths, crateRoots);
      if (imps.length > 0) resolvedImportsByTest.set(f, imps);
    }
  };

  const dirtySlices = new Set<number>();
  for (let i = 0; i < slices.length; i++) {
    const s = slices[i]!;
    let frontier = [...new Set([...s.files.filter((f) => isHelperOrTest(f)), ...s.parity_files])];
    const visited = new Set<string>(frontier);
    while (frontier.length > 0) {
      ensureScanned(frontier);
      const nextFrontier: string[] = [];
      for (const cur of frontier) {
        for (const dep of resolvedImportsByTest.get(cur) ?? []) {
          if (!isHelperOrTest(dep) || visited.has(dep)) continue;
          visited.add(dep);
          nextFrontier.push(dep);
          if (!floatingPresent.has(dep)) continue;
          const curOwner = ownerIdxByFloating.get(dep);
          if (curOwner === undefined || curOwner > i) {
            const meta = floatingTests.get(dep);
            if (curOwner === undefined) {
              unattachedSet.delete(dep);
            } else {
              const prev = slices[curOwner]!;
              prev.files = prev.files.filter((f) => f !== dep);
              if (meta) {
                prev.excluded_lines = Math.max(0, prev.excluded_lines - meta.lines);
                if (meta.status.startsWith('R') && meta.oldPath && meta.oldPath !== meta.path) {
                  prev.deleted_files = prev.deleted_files.filter((d) => d !== meta.oldPath);
                }
              }
              if (!prev.depends_on_slices.includes(s.id)) {
                prev.depends_on_slices = [...prev.depends_on_slices, s.id].sort();
              }
              dirtySlices.add(curOwner);
            }
            if (!s.files.includes(dep)) {
              s.files = [...s.files, dep].sort();
              if (meta) {
                s.excluded_lines += meta.lines;
                if (meta.status.startsWith('R') && meta.oldPath && meta.oldPath !== meta.path && !s.deleted_files.includes(meta.oldPath)) {
                  s.deleted_files = [...s.deleted_files, meta.oldPath].sort();
                }
              }
              dirtySlices.add(i);
            }
            ownerIdxByFloating.set(dep, i);
          } else if (curOwner < i) {
            const ownerId = slices[curOwner]!.id;
            if (!s.depends_on_slices.includes(ownerId)) {
              s.depends_on_slices = [...s.depends_on_slices, ownerId].sort();
            }
          }
        }
      }
      frontier = nextFrontier;
    }
  }
  for (const idx of dirtySlices) {
    const s = slices[idx]!;
    s.cut_commands = buildCut(s.files, s.deleted_files, s.file_parts);
  }
}

function orderHelpersBeforeImporters(
  files: readonly string[],
  resolvedImportsByTest: ReadonlyMap<string, string[]>,
): string[] {
  const fileSet = new Set(files);
  const visited = new Set<string>();
  const ordered: string[] = [];
  const visit = (f: string) => {
    if (visited.has(f)) return;
    visited.add(f);
    for (const dep of resolvedImportsByTest.get(f) ?? []) {
      if (fileSet.has(dep)) visit(dep);
    }
    ordered.push(f);
  };
  for (const f of [...files].sort()) visit(f);
  return ordered;
}

export function attachTestsToPlannedSlices(opts: {
  repoRoot: string;
  slices: MutableSliceLike[];
  memberMap: ReadonlyArray<{ id: string; paths?: string[]; parity_files?: string[] }>;
  testGlobs?: readonly string[];
  ciGlobs: readonly string[];
  floatingTests: ReadonlyMap<string, FloatingTestMeta>;
  trunkTree: ReadonlyMap<string, TreeEntry>;
  allCiParityFiles: readonly string[];
  changedParityFiles: ReadonlySet<string>;
  cap: number;
  cutMode: 'base_ancestor_of_trunk' | 'diverged_3way';
  buildCut: (present: string[], deleted: string[], parts?: readonly SliceFilePart[]) => string[];
}): void {
  const { repoRoot, slices, memberMap, testGlobs, ciGlobs, floatingTests, trunkTree, allCiParityFiles, changedParityFiles, cap, cutMode, buildCut } = opts;
  const memberById = new Map(memberMap.map((m) => [m.id, m]));

  const targets: TestAttachmentTarget[] = slices.map((s) => {
    const explicit = new Set<string>();
    const explicitGlobs: string[] = [];
    for (const rawId of s.members) {
      const baseId = rawId.endsWith(':strict') ? rawId.slice(0, -':strict'.length) : rawId;
      const member = memberById.get(baseId);
      const validPfs = (member?.parity_files ?? []).filter(
        (pf) => allCiParityFiles.length === 0 || allCiParityFiles.includes(pf) || changedParityFiles.has(pf) || trunkTree.has(pf),
      );
      if (validPfs.length > 0) {
        for (const pf of validPfs) explicit.add(pf);
        if (member?.paths) explicitGlobs.push(...member.paths);
      }
    }
    const partPaths = (s.file_parts ?? []).map((p) => p.path);
    const sourceFiles = [...new Set([...s.files, ...partPaths])].filter((f) => !matchesAnyGlob(f, testGlobs));
    const explicitCoveredSources =
      explicitGlobs.length > 0
        ? sourceFiles.filter((sf) => matchesAnyGlob(sf, explicitGlobs))
        : explicit.size > 0
          ? sourceFiles
          : [];
    return {
      id: s.id,
      sourceFiles,
      explicitParityFiles: [...explicit].sort(),
      explicitCoveredSources,
      alreadyIncludedFiles: s.files,
    };
  });

  const floatingPresent = new Set<string>();
  const floatingDeleted: string[] = [];
  const existingInBaseFiles = new Set<string>();
  for (const [p, meta] of floatingTests) {
    if (meta.status === 'D') {
      floatingDeleted.push(p);
    } else {
      floatingPresent.add(p);
      if (meta.status !== 'A') existingInBaseFiles.add(p);
    }
  }
  for (const pf of allCiParityFiles) {
    if (floatingTests.get(pf)?.status !== 'A') existingInBaseFiles.add(pf);
  }

  const assoc = associateTestsToTargets({
    repoRoot,
    treeEntries: trunkTree,
    targets,
    ciParityGlobs: ciGlobs,
    candidateTestFiles: allCiParityFiles,
    floatingChangedTestFiles: floatingPresent,
    existingInBaseFiles,
  });

  const ownerIdxByFloating = new Map<string, number>();
  for (let i = 0; i < slices.length; i++) {
    const s = slices[i]!;
    const attached = assoc.targetAttachedFiles.get(s.id) ?? [];
    if (attached.length > 0) {
      const fileSet = new Set(s.files);
      const delSet = new Set(s.deleted_files);
      for (const tf of attached) {
        ownerIdxByFloating.set(tf, i);
        fileSet.add(tf);
        const meta = floatingTests.get(tf);
        if (meta) {
          s.excluded_lines += meta.lines;
          if (meta.status.startsWith('R') && meta.oldPath && meta.oldPath !== meta.path) {
            delSet.add(meta.oldPath);
          }
        }
      }
      s.files = [...fileSet].sort();
      s.deleted_files = [...delSet].sort();
      s.cut_commands = buildCut(s.files, s.deleted_files, s.file_parts);
    }
    s.parity_files = assoc.targetParityFiles.get(s.id) ?? [];
  }

  const unattachedSet = new Set<string>(assoc.unattachedFiles);
  pullImportedTestHelpers({
    repoRoot,
    slices,
    floatingTests,
    floatingPresent,
    ownerIdxByFloating,
    unattachedSet,
    resolvedImportsByTest: assoc.resolvedImportsByTest,
    testGlobs,
    ciGlobs,
    trunkTree,
    buildCut,
  });

  const ownerByNewAttached = new Map<string, string>();
  for (const [tf, ownerIdx] of ownerIdxByFloating) {
    if (!existingInBaseFiles.has(tf)) ownerByNewAttached.set(tf, slices[ownerIdx]!.id);
  }
  for (const s of slices) {
    for (const pf of s.parity_files) {
      const ownerId = ownerByNewAttached.get(pf);
      if (ownerId && ownerId !== s.id && !s.depends_on_slices.includes(ownerId)) {
        s.depends_on_slices = [...s.depends_on_slices, ownerId].sort();
      }
    }
  }

  const orderedUnattached = orderHelpersBeforeImporters([...unattachedSet], assoc.resolvedImportsByTest);
  const remaining = [...orderedUnattached, ...floatingDeleted.sort()];
  if (remaining.length === 0) return;
  slices.push(...buildUnattachedTestChunks(remaining, floatingTests, cap, ciGlobs, cutMode, buildCut, slices.length));
}
