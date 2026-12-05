import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteSync } from '../fs-atomic';
import { assertNoUserSymlinks } from '../safe-report-root';
import { getPortStateDir, serializePlanForDisk } from './report';
import { assertAdapterSucceeded, assertSafeCandidateCiEvent, registerCleanupHook, resolveMaxOutputBytes, runAdapterCommand } from './exec';
import {
  countBlobLines,
  createPrivateWorktree,
  diffNumstatAndRaw,
  isAncestor,
  listMergeBases,
  listTreeEntries,
  matchesAnyGlob,
  revParse,
} from './git';
import { extractNameLevelDiffEdges } from './name-deps';
import type { ChangedSymbolInfo } from './name-deps-symbols';
import { splitOversizedSccFileHunks } from './plan-hunk-split';
import {
  buildCutRecipe,
  buildUnitFromClassified,
  collectStaticMemberEdges,
  expandUnitIds,
  orderUnitsWithFolderSplitting,
} from './plan-scc';
import { attachTestsToPlannedSlices, type FloatingTestMeta } from './test-attach';
import {
  PortError,
  type GitDiffEntry,
  type LineCountMode,
  type LoadedPortConfig,
  type MemberMapEntry,
  type OversizedScc,
  type PlanResult,
  type PortPathsConfig,
  type SliceFilePart,
  type SliceSpec,
  type SliceUnit,
  type TreeEntry,
} from './types';

const DEFAULT_LOCKFILE_GLOBS = [
  '**/Cargo.lock', '**/bun.lock', '**/bun.lockb', '**/package-lock.json', '**/pnpm-lock.yaml',
  '**/yarn.lock', '**/poetry.lock', '**/uv.lock', '**/go.sum',
  'Cargo.lock', 'bun.lock', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock',
];

const WORKFLOW_GLOBS = ['.github/workflows/**', '.github/workflows/*'];

export interface ClassifiedFile {
  entry: GitDiffEntry;
  lines: number;
  excluded: boolean;
  countedSource: boolean;
  uncountableBinarySource: boolean;
  strict: boolean;
  strictReasons: string[];
}

export function isCountedSourcePath(p: string, pathsCfg: PortPathsConfig): boolean {
  const isTest = matchesAnyGlob(p, pathsCfg.test_globs);
  const isFixture = matchesAnyGlob(p, pathsCfg.fixture_globs);
  const lockGlobs = pathsCfg.lockfile_globs ?? DEFAULT_LOCKFILE_GLOBS;
  const isLockfile = matchesAnyGlob(p, lockGlobs);
  if (isTest || isFixture || isLockfile) return false;
  return (
    matchesAnyGlob(p, pathsCfg.port_paths) ||
    matchesAnyGlob(p, pathsCfg.shared_paths) ||
    matchesAnyGlob(p, pathsCfg.port_named_globs)
  );
}

export function classifyDiffEntry(
  entry: GitDiffEntry,
  pathsCfg: PortPathsConfig,
  mode: LineCountMode,
  blobLineCounter?: (oid: string) => number | null,
): ClassifiedFile {
  const p = entry.path;
  const isTest = matchesAnyGlob(p, pathsCfg.test_globs);
  const isFixture = matchesAnyGlob(p, pathsCfg.fixture_globs);
  const lockGlobs = pathsCfg.lockfile_globs ?? DEFAULT_LOCKFILE_GLOBS;
  const isLockfile = matchesAnyGlob(p, lockGlobs);
  const isPort = matchesAnyGlob(p, pathsCfg.port_paths);
  const isPortNamed = matchesAnyGlob(p, pathsCfg.port_named_globs);
  const isShared = matchesAnyGlob(p, pathsCfg.shared_paths);
  const isWorkflow = matchesAnyGlob(p, WORKFLOW_GLOBS);
  const isStrictGlob = matchesAnyGlob(p, pathsCfg.strict_globs);
  const isBinaryAllowed = matchesAnyGlob(p, pathsCfg.binary_source_allow_globs);

  const oldP = entry.oldPath && entry.status.startsWith('R') ? entry.oldPath : undefined;
  const addStrictReasons = (target: string, out: string[]) => {
    const push = (r: string) => { if (!out.includes(r)) out.push(r); };
    if (matchesAnyGlob(target, pathsCfg.shared_paths)) push('shared_path');
    if (matchesAnyGlob(target, lockGlobs)) push('lockfile');
    if (matchesAnyGlob(target, WORKFLOW_GLOBS)) push('ci_workflow');
    if (matchesAnyGlob(target, pathsCfg.strict_globs)) push('strict_glob');
    if (/(?:^|\/)migrations?\//i.test(target)) push('migration');
  };
  const strictReasons: string[] = [];
  addStrictReasons(p, strictReasons);
  if (oldP) addStrictReasons(oldP, strictReasons);

  const excluded = isTest || isFixture || isLockfile;
  const inSourceScope = isPort || isShared || isPortNamed;
  const oldCountedSource = oldP ? isCountedSourcePath(oldP, pathsCfg) : false;
  const countedSource = (inSourceScope && !excluded) || oldCountedSource;
  let uncountableBinarySource =
    inSourceScope && !excluded && !isBinaryAllowed && entry.binary && !entry.symlink;
  let lines = entry.binary ? 0 : mode === 'added' ? entry.added : entry.added + entry.deleted;
  if (
    countedSource &&
    !entry.binary &&
    !entry.symlink &&
    entry.oldPath &&
    entry.status.startsWith('R') &&
    !isCountedSourcePath(entry.oldPath, pathsCfg) &&
    blobLineCounter
  ) {
    const counted = blobLineCounter(entry.newOid);
    if (counted === null) {
      uncountableBinarySource = true;
    } else {
      lines = Math.max(lines, counted);
    }
  }

  return {
    entry,
    lines,
    excluded,
    countedSource,
    uncountableBinarySource,
    strict: strictReasons.length > 0,
    strictReasons,
  };
}

function directoryGroupId(filePath: string): string {
  const segs = filePath.split('/');
  if (segs.length <= 1) return 'dir:root';
  if (segs.length === 2) return `dir:${segs[0]}`;
  return `dir:${segs[0]}/${segs[1]}`;
}

function matchMemberForFile(filePath: string, memberMap: readonly MemberMapEntry[]): MemberMapEntry | null {
  for (const m of memberMap) {
    if (matchesAnyGlob(filePath, m.paths)) return m;
  }
  return null;
}

function mergeStaticAndNameDeps(
  loaded: LoadedPortConfig,
  repoRoot: string,
  trunkSha: string,
  diffEntries: readonly GitDiffEntry[],
  trunkTree: ReadonlyMap<string, TreeEntry>,
  units: ReadonlyMap<string, SliceUnit>,
): {
  hardEdges: Map<string, Set<string>>;
  softEdges: Map<string, Set<string>>;
  fileHardEdges: Map<string, Set<string>>;
  fileSoftEdges: Map<string, Set<string>>;
  changedExportsByFile?: Map<string, Map<string, ChangedSymbolInfo>>;
  newFiles?: Set<string>;
  edgeCount: number;
  warnings: string[];
} {
  const unitIds = new Set(units.keys());
  const { edges: hardEdges, count: memberCount } = collectStaticMemberEdges(loaded.memberMap, unitIds);
  const softEdges = new Map<string, Set<string>>();
  for (const id of unitIds) softEdges.set(id, new Set());
  let edgeCount = memberCount;
  const nameRes = extractNameLevelDiffEdges({ repoRoot, diffEntries, trunkTree, units, trunkSha });
  const mergeInto = (src: ReadonlyMap<string, Set<string>>, dst: Map<string, Set<string>>, skip?: ReadonlyMap<string, Set<string>>) => {
    for (const [from, tos] of src) {
      const b = dst.get(from);
      if (!b) continue;
      for (const to of tos) {
        if (from !== to && unitIds.has(to) && !skip?.get(from)?.has(to) && !b.has(to)) { b.add(to); edgeCount++; }
      }
    }
  };
  mergeInto(nameRes.hardEdges, hardEdges);
  mergeInto(nameRes.softEdges, softEdges, hardEdges);
  return {
    hardEdges,
    softEdges,
    fileHardEdges: nameRes.fileHardEdges,
    fileSoftEdges: nameRes.fileSoftEdges,
    changedExportsByFile: nameRes.changedExportsByFile,
    newFiles: nameRes.newFiles,
    edgeCount,
    warnings: nameRes.warnings,
  };
}

async function resolveAdapterDeps(
  loaded: LoadedPortConfig,
  repoRoot: string,
  trunkSha: string,
  diffEntries: readonly GitDiffEntry[],
  trunkTree: ReadonlyMap<string, TreeEntry>,
  units: ReadonlyMap<string, SliceUnit>,
  opts: { allowRepoCommands: boolean; maxOutputBytes: number },
): Promise<{
  hardEdges: Map<string, Set<string>>;
  softEdges: Map<string, Set<string>>;
  fileHardEdges?: Map<string, Set<string>>;
  fileSoftEdges?: Map<string, Set<string>>;
  changedExportsByFile?: Map<string, Map<string, ChangedSymbolInfo>>;
  newFiles?: Set<string>;
  mode: PlanResult['dep_order'];
  warnings: string[];
}> {
  const unitIds = new Set(units.keys());
  const depsCmd = loaded.config.commands?.deps_cmd;
  if (!depsCmd) {
    const { hardEdges, softEdges, fileHardEdges, fileSoftEdges, changedExportsByFile, newFiles, edgeCount, warnings } = mergeStaticAndNameDeps(
      loaded,
      repoRoot,
      trunkSha,
      diffEntries,
      trunkTree,
      units,
    );
    return { hardEdges, softEdges, fileHardEdges, fileSoftEdges, changedExportsByFile, newFiles, mode: edgeCount > 0 ? 'static' : 'none', warnings };
  }
  const { edges } = collectStaticMemberEdges(loaded.memberMap, unitIds);
  const emptySoft = new Map<string, Set<string>>();
  for (const id of unitIds) emptySoft.set(id, new Set());
  if (!opts.allowRepoCommands) {
    return {
      hardEdges: edges,
      softEdges: emptySoft,
      mode: 'partial_no_exec',
      warnings: ['commands.deps_cmd is configured but --allow-repo-commands was not passed; using static dependency edges only (dep_order=partial_no_exec)'],
    };
  }
  assertSafeCandidateCiEvent();
  const wtParent = path.join(getPortStateDir(repoRoot), 'worktrees');
  const wt = createPrivateWorktree(repoRoot, wtParent, trunkSha, 'plan-deps');
  const unhook = registerCleanupHook(wt.cleanup);
  let run: Awaited<ReturnType<typeof runAdapterCommand>>;
  try {
    run = await runAdapterCommand({
      name: 'commands.deps_cmd',
      spec: depsCmd,
      cwd: wt.worktreeDir,
      allowRepoCommands: true,
      configProvenance: loaded.trust === 'base' ? 'base' : 'candidate',
      vars: { worktree: wt.worktreeDir, base: loaded.baseSha, trunk: trunkSha },
      envPassthrough: loaded.config.commands?.env_passthrough,
      timeoutMs: loaded.config.commands?.timeout_ms,
      maxOutputBytes: opts.maxOutputBytes,
    });
    assertAdapterSucceeded('commands.deps_cmd', run, opts.maxOutputBytes);
  } finally {
    unhook();
    wt.cleanup();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(run.stdoutRaw.toString('utf8'));
  } catch (err) {
    throw new PortError('PORT_ADAPTER_FAILED', 'commands.deps_cmd returned invalid JSON: ' + (err as Error).message);
  }
  const addMappedEdge = (fromRaw: string, toRaw: string) => {
    if (!fromRaw || !toRaw || fromRaw === toRaw) return;
    for (const f of expandUnitIds(fromRaw, unitIds)) {
      for (const t of expandUnitIds(toRaw, unitIds)) {
        if (f !== t) edges.get(f)!.add(t);
      }
    }
  };
  const failSchema = (msg: string): never => { throw new PortError('PORT_ADAPTER_FAILED', 'commands.deps_cmd ' + msg); };
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return failSchema('must return a JSON object with "edges" or "nodes"');
  const rec = parsed as Record<string, unknown>;
  const hasEdges = Object.prototype.hasOwnProperty.call(rec, 'edges');
  const hasNodes = Object.prototype.hasOwnProperty.call(rec, 'nodes');
  if (!hasEdges && !hasNodes) return failSchema('JSON must declare an "edges" array or "nodes" map');
  if (hasEdges) {
    if (!Array.isArray(rec.edges)) return failSchema('"edges" must be an array');
    for (const e of rec.edges as unknown[]) {
      if (!e || typeof e !== 'object' || Array.isArray(e)) return failSchema('"edges" entries must be { from, to } objects');
      const { from: fromVal, to: toVal } = e as Record<string, unknown>;
      if (typeof fromVal !== 'string' || !fromVal.trim() || typeof toVal !== 'string' || !toVal.trim()) return failSchema('edges require non-empty string "from" and "to"');
      addMappedEdge(fromVal, toVal);
    }
  }
  if (hasNodes) {
    if (!rec.nodes || typeof rec.nodes !== 'object' || Array.isArray(rec.nodes)) return failSchema('"nodes" must be an object map');
    for (const [id, info] of Object.entries(rec.nodes as Record<string, unknown>)) {
      if (!info || typeof info !== 'object' || Array.isArray(info)) return failSchema(`nodes["${id}"] must be an object`);
      const depsArr = (info as Record<string, unknown>).depends_on;
      if (depsArr !== undefined) {
        if (!Array.isArray(depsArr) || depsArr.some((d) => typeof d !== 'string')) return failSchema(`nodes["${id}"].depends_on must be a string array`);
        for (const d of depsArr as string[]) addMappedEdge(id, d);
      }
    }
  }
  return { hardEdges: edges, softEdges: emptySoft, mode: 'full', warnings: [] };
}

function subdivideAutoBucket(
  items: readonly ClassifiedFile[],
  depth: number,
  cap: number,
  strictSuffix: string,
  out: Map<string, SliceUnit>,
  autoUnitItems: Map<string, ClassifiedFile[]>,
): void {
  const buckets = new Map<string, ClassifiedFile[]>();
  for (const cls of items) {
    const segs = cls.entry.path.split('/');
    const key =
      segs.length <= depth || depth > 16
        ? 'file:' + cls.entry.path + strictSuffix
        : 'dir:' + segs.slice(0, depth).join('/') + strictSuffix;
    let arr = buckets.get(key);
    if (!arr) {
      arr = [];
      buckets.set(key, arr);
    }
    arr.push(cls);
  }
  for (const [key, bucket] of buckets) {
    const lines = bucket.reduce((s, c) => s + (c.countedSource ? c.lines : 0), 0);
    if (lines > cap && bucket.length > 1) {
      if (buckets.size === 1 && depth > 16) {
        for (const c of bucket) {
          const fk = 'file:' + c.entry.path + strictSuffix;
          out.set(fk, buildUnitFromClassified(fk, [c], strictSuffix.length > 0));
        }
      } else {
        subdivideAutoBucket(bucket, depth + 1, cap, strictSuffix, out, autoUnitItems);
      }
    } else {
      out.set(key, buildUnitFromClassified(key, bucket, strictSuffix.length > 0));
      if (key.startsWith('dir:')) autoUnitItems.set(key, bucket);
    }
  }
}

function collectSliceUnits(
  repoRoot: string,
  diffEntries: readonly GitDiffEntry[],
  loaded: LoadedPortConfig,
  lineMode: LineCountMode,
  changedParityFiles: ReadonlySet<string>,
  cap: number,
): {
  units: Map<string, SliceUnit>;
  autoUnitItems: Map<string, ClassifiedFile[]>;
  floatingTests: Map<string, ClassifiedFile>;
  uncountableSources: string[];
  totalSourceLines: number;
  totalExcludedLines: number;
} {
  const units = new Map<string, SliceUnit>();
  const autoEntries = new Map<string, ClassifiedFile[]>();
  const floatingTests = new Map<string, ClassifiedFile>();
  const uncountableSources: string[] = [];
  let totalSourceLines = 0;
  let totalExcludedLines = 0;
  const countLines = (oid: string) => countBlobLines(repoRoot, oid);
  const explicitMemberParity = new Set(loaded.memberMap.flatMap((m) => m.parity_files ?? []));

  for (const entry of diffEntries) {
    const cls = classifyDiffEntry(entry, loaded.config.paths, lineMode, countLines);
    if (cls.uncountableBinarySource) uncountableSources.push(entry.path);
    if (cls.countedSource) totalSourceLines += cls.lines;
    else if (cls.excluded) totalExcludedLines += cls.lines;

    const member =
      matchMemberForFile(entry.path, loaded.memberMap) ??
      (entry.oldPath && entry.status.startsWith('R') ? matchMemberForFile(entry.oldPath, loaded.memberMap) : null);
    const isTest = matchesAnyGlob(entry.path, loaded.config.paths.test_globs);
    const isParityOrDeclared = changedParityFiles.has(entry.path) || explicitMemberParity.has(entry.path);
    if (!member && !cls.strict && !cls.countedSource && (isTest || isParityOrDeclared)) {
      floatingTests.set(entry.path, cls);
      continue;
    }

    const carryExcluded =
      cls.excluded &&
      (Boolean(member) ||
        matchesAnyGlob(entry.path, loaded.config.paths.port_paths) ||
        matchesAnyGlob(entry.path, loaded.config.paths.port_named_globs));
    if (!cls.countedSource && !cls.strict && !isParityOrDeclared && !carryExcluded) continue;

    const baseUnitId = member ? member.id : directoryGroupId(entry.path);
    const splitStrict = cls.strict && !member?.strict;
    const unitId = splitStrict ? baseUnitId + ':strict' : baseUnitId;
    if (!member) {
      let arr = autoEntries.get(unitId);
      if (!arr) {
        arr = [];
        autoEntries.set(unitId, arr);
      }
      arr.push(cls);
    }
    let unit = units.get(unitId);
    if (!unit) {
      unit = {
        id: unitId,
        files: [],
        deleted_files: [],
        source_lines: 0,
        excluded_lines: 0,
        strict: Boolean(member?.strict) || splitStrict,
        strict_reasons: member?.strict ? ['member_strict'] : [],
        depends_on: [...(member?.depends_on ?? [])],
        parity_files: [],
      };
      units.set(unitId, unit);
    }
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

  const autoUnitItems = new Map<string, ClassifiedFile[]>();
  // Recursively subdivide oversized auto-grouped directory units into subdirs and individual files.
  for (const [unitId, items] of autoEntries) {
    const unit = units.get(unitId);
    if (!unit) continue;
    if (unit.source_lines <= cap || items.length <= 1) {
      if (unitId.startsWith('dir:')) autoUnitItems.set(unitId, items);
      continue;
    }
    units.delete(unitId);
    const strictSuffix = unitId.endsWith(':strict') ? ':strict' : '';
    const subUnits = new Map<string, SliceUnit>();
    subdivideAutoBucket(items, 3, cap, strictSuffix, subUnits, autoUnitItems);
    for (const [subId, subUnit] of subUnits) units.set(subId, subUnit);
  }

  for (const u of units.values()) {
    u.files.sort();
    u.deleted_files.sort();
  }
  return { units, autoUnitItems, floatingTests, uncountableSources, totalSourceLines, totalExcludedLines };
}

function toFloatingMeta(floatingTests: ReadonlyMap<string, ClassifiedFile>): Map<string, FloatingTestMeta> {
  const out = new Map<string, FloatingTestMeta>();
  for (const [p, cls] of floatingTests) {
    out.set(p, { path: cls.entry.path, oldPath: cls.entry.oldPath, status: cls.entry.status, lines: cls.lines });
  }
  return out;
}

function packSccsIntoSlices(
  sccs: readonly string[][],
  units: ReadonlyMap<string, SliceUnit>,
  edges: ReadonlyMap<string, Set<string>>,
  cap: number,
  cutMode: SliceSpec['cut_mode'],
  mergeBase: string,
  trunkRef: string,
): {
  slices: SliceSpec[];
  oversizedUnits: PlanResult['oversized_units'];
  oversizedSccs: OversizedScc[];
  mixedStrictSccs: OversizedScc[];
} {
  const oversizedUnits: PlanResult['oversized_units'] = [];
  const oversizedSccs: OversizedScc[] = [];
  const mixedStrictSccs: OversizedScc[] = [];
  for (const comp of sccs) {
    const compLines = comp.reduce((s, id) => s + (units.get(id)?.source_lines ?? 0), 0);
    if (comp.length > 1) {
      const compSet = new Set(comp);
      const hasStrict = comp.some((id) => Boolean(units.get(id)?.strict));
      const hasNonStrict = comp.some((id) => !units.get(id)?.strict);
      if (hasStrict && hasNonStrict) {
        let from = comp[0]!;
        let to = comp[1]!;
        for (const u of comp) {
          const uStrict = Boolean(units.get(u)?.strict);
          const cross = [...(edges.get(u) ?? [])].find((d) => compSet.has(d) && Boolean(units.get(d)?.strict) !== uStrict);
          if (cross) { from = u; to = cross; break; }
        }
        mixedStrictSccs.push({
          members: comp,
          source_lines: compLines,
          cap_source_lines: cap,
          cycle_break: { from, to, suggestion: 'extract a thin shared interface between "' + from + '" and "' + to + '" to break the strict/non-strict dependency cycle before slicing' },
        });
      }
      if (compLines > cap) {
        const sortedByLines = [...comp].sort((a, b) => (units.get(a)?.source_lines ?? 0) - (units.get(b)?.source_lines ?? 0));
        const from = sortedByLines[0]!;
        const to = [...(edges.get(from) ?? [])].find((d) => compSet.has(d)) ?? sortedByLines[1]!;
        oversizedSccs.push({
          members: comp,
          source_lines: compLines,
          cap_source_lines: cap,
          cycle_break: { from, to, suggestion: 'extract a thin shared interface between "' + from + '" and "' + to + '" to break the cycle before slicing' },
        });
      }
    } else if (comp.length === 1 && compLines > cap) {
      oversizedUnits.push({ id: comp[0]!, source_lines: compLines, cap_source_lines: cap });
    }
  }

  const slices: SliceSpec[] = [];
  const memberToSlice = new Map<string, string>();
  let curMembers: string[] = [];
  let curFiles: string[] = [];
  let curFileParts: SliceFilePart[] = [];
  let curPartPaths = new Set<string>();
  let curDeleted: string[] = [];
  let curLines = 0;
  let curExcluded = 0;
  let curStrict = false;
  let curStrictReasons = new Set<string>();
  let curParity = new Set<string>();

  const flushSlice = () => {
    if (curMembers.length === 0) return;
    const idx = slices.length + 1;
    const id = 'slice-' + String(idx).padStart(2, '0');
    const depSliceSet = new Set<string>();
    for (const m of curMembers) {
      for (const dep of edges.get(m) ?? []) {
        const depSlice = memberToSlice.get(dep);
        if (depSlice && depSlice !== id) depSliceSet.add(depSlice);
      }
    }
    const present = [...new Set(curFiles)].sort();
    const deleted = [...new Set(curDeleted)].sort();
    const parts = curFileParts.length > 0 ? [...curFileParts] : undefined;
    slices.push({
      index: idx, id, members: [...curMembers], files: present, ...(parts ? { file_parts: parts } : {}), deleted_files: deleted,
      source_lines: curLines, excluded_lines: curExcluded, strict: curStrict,
      strict_reasons: [...curStrictReasons].sort(), depends_on_slices: [...depSliceSet].sort(),
      parity_files: [...curParity].sort(), cut_mode: cutMode,
      cut_commands: buildCutRecipe(cutMode, mergeBase, trunkRef, present, deleted, parts),
    });
    for (const m of curMembers) memberToSlice.set(m, id);
    curMembers = []; curFiles = []; curFileParts = []; curPartPaths = new Set(); curDeleted = []; curLines = 0; curExcluded = 0;
    curStrict = false; curStrictReasons = new Set(); curParity = new Set();
  };

  for (const comp of sccs) {
    const compLines = comp.reduce((s, id) => s + (units.get(id)?.source_lines ?? 0), 0);
    const compStrict = comp.some((id) => units.get(id)?.strict);
    const compConflictsPart = comp.some((id) =>
      (units.get(id)?.file_parts ?? []).some((fp) => curPartPaths.has(fp.path) || curFiles.includes(fp.path)),
    );
    if (curMembers.length > 0 && (curLines + compLines > cap || curStrict || compStrict || compConflictsPart)) flushSlice();
    for (const id of comp) {
      const u = units.get(id)!;
      curMembers.push(id); curFiles.push(...u.files); curDeleted.push(...u.deleted_files);
      for (const fp of u.file_parts ?? []) { curFileParts.push(fp); curPartPaths.add(fp.path); }
      curLines += u.source_lines; curExcluded += u.excluded_lines;
      if (u.strict) { curStrict = true; u.strict_reasons.forEach((r) => curStrictReasons.add(r)); }
      u.parity_files.forEach((pf) => curParity.add(pf));
    }
    if (curStrict || curLines >= cap) flushSlice();
  }
  flushSlice();
  return { slices, oversizedUnits, oversizedSccs, mixedStrictSccs };
}

export interface StaticPlanOutcome {
  ok: boolean;
  slices: SliceSpec[];
  planError?: string;
  warnings: string[];
}

export function computeStaticPlannedSlices(opts: {
  repoRoot: string;
  loaded: LoadedPortConfig;
  mergeBase: string;
  trunkSha: string;
  diffEntries: readonly GitDiffEntry[];
  trunkTree: ReadonlyMap<string, TreeEntry>;
}): StaticPlanOutcome {
  const { repoRoot, loaded, mergeBase, trunkSha, diffEntries, trunkTree } = opts;
  const cap = loaded.limits.cap_source_lines;
  const lineMode = loaded.limits.line_count_mode;
  const ciParityGlobs = loaded.config.ci_parity?.globs ?? [];
  const allCiParityFiles = ciParityGlobs.length > 0
    ? [...trunkTree.keys()].filter((p) => matchesAnyGlob(p, ciParityGlobs)).sort()
    : [];
  const changedParityFiles = new Set(diffEntries.map((d) => d.path).filter((p) => matchesAnyGlob(p, ciParityGlobs)));
  const { units, autoUnitItems, floatingTests, uncountableSources } = collectSliceUnits(
    repoRoot, diffEntries, loaded, lineMode, changedParityFiles, cap,
  );
  const { hardEdges, softEdges, fileHardEdges, fileSoftEdges, changedExportsByFile, newFiles, warnings } = mergeStaticAndNameDeps(
    loaded,
    repoRoot,
    trunkSha,
    diffEntries,
    trunkTree,
    units,
  );
  const folderOrdered = orderUnitsWithFolderSplitting({
    units,
    autoUnitItems,
    memberMap: loaded.memberMap,
    hardEdges,
    softEdges,
    fileHardEdges,
    fileSoftEdges,
    cap,
  });
  const { sccs, effectiveEdges } = splitOversizedSccFileHunks({
    repoRoot,
    units,
    diffEntries,
    trunkTree,
    memberMap: loaded.memberMap,
    hardEdges: folderOrdered.hardEdges,
    softEdges: folderOrdered.softEdges,
    fileHardEdges,
    changedExportsByFile,
    newFiles,
    cap,
    lineMode,
    initialOrdered: folderOrdered,
  });
  const cutMode: SliceSpec['cut_mode'] = isAncestor(repoRoot, loaded.baseSha, trunkSha)
    ? 'base_ancestor_of_trunk'
    : 'diverged_3way';
  const { slices, oversizedUnits, oversizedSccs, mixedStrictSccs } = packSccsIntoSlices(
    sccs, units, effectiveEdges, cap, cutMode, mergeBase, trunkSha,
  );
  const planErrors: string[] = [];
  if (uncountableSources.length > 0) planErrors.push(uncountableSources.length + ' uncountable binary source file(s)');
  if (mixedStrictSccs.length > 0) planErrors.push(mixedStrictSccs.length + ' strict/non-strict dependency cycle(s)');
  if (oversizedSccs.length > 0) planErrors.push(oversizedSccs.length + ' dependency cycle(s) exceed ' + cap + ' source lines');
  if (oversizedUnits.length > 0) planErrors.push(oversizedUnits.length + ' unit(s) exceed cap ' + cap + ' source lines');
  if (planErrors.length > 0) return { ok: false, slices: [], planError: planErrors.join('; '), warnings };
  attachTestsToPlannedSlices({
    repoRoot, slices, memberMap: loaded.memberMap, testGlobs: loaded.config.paths.test_globs,
    ciGlobs: ciParityGlobs, floatingTests: toFloatingMeta(floatingTests), trunkTree, allCiParityFiles,
    changedParityFiles, cap, cutMode,
    buildCut: (present, deleted, parts) => buildCutRecipe(cutMode, mergeBase, trunkSha, present, deleted, parts),
  });
  return { ok: true, slices, warnings };
}

export interface RunPlanOpts {
  repoRoot: string;
  loaded: LoadedPortConfig;
  capOverride?: number;
  lineCountModeOverride?: LineCountMode;
  allowRepoCommands?: boolean;
  maxOutputBytesOverride?: number;
  writePath?: string;
  publicSafe?: boolean;
}

export async function runPlan(opts: RunPlanOpts): Promise<PlanResult> {
  const { repoRoot, loaded } = opts;
  const trunkSha = loaded.trunkSha ?? revParse(repoRoot, loaded.trunkRef);
  const mergeBases = listMergeBases(repoRoot, loaded.baseSha, trunkSha);
  if (mergeBases.length === 0) {
    throw new PortError(
      'PORT_SHALLOW_CLONE',
      'no common merge-base found between ' + loaded.baseRef + ' (' + loaded.baseSha.slice(0, 12) + ') and ' + loaded.trunkRef + ' (' + trunkSha.slice(0, 12) + '); fetch full history before running plan',
    );
  }
  const mergeBase = mergeBases[0]!;
  const baseIsAnc = isAncestor(repoRoot, loaded.baseSha, trunkSha);
  const cutMode: SliceSpec['cut_mode'] = baseIsAnc ? 'base_ancestor_of_trunk' : 'diverged_3way';
  const cap = opts.capOverride ?? loaded.limits.cap_source_lines;
  const lineMode = opts.lineCountModeOverride ?? loaded.limits.line_count_mode;
  const maxOutputBytes = resolveMaxOutputBytes(opts.maxOutputBytesOverride, loaded.config.commands?.max_output_bytes);

  const diffEntries = diffNumstatAndRaw(repoRoot, mergeBase, trunkSha);
  const trunkTree = listTreeEntries(repoRoot, trunkSha);
  const ciParityGlobs = loaded.config.ci_parity?.globs ?? [];
  const allCiParityFiles = ciParityGlobs.length > 0
    ? [...trunkTree.keys()].filter((p) => matchesAnyGlob(p, ciParityGlobs)).sort()
    : [];
  const changedParityFiles = new Set(
    diffEntries.map((d) => d.path).filter((p) => matchesAnyGlob(p, ciParityGlobs)),
  );

  const { units, autoUnitItems, floatingTests, uncountableSources, totalSourceLines, totalExcludedLines } = collectSliceUnits(
    repoRoot, diffEntries, loaded, lineMode, changedParityFiles, cap,
  );
  const depRes = await resolveAdapterDeps(loaded, repoRoot, trunkSha, diffEntries, trunkTree, units, {
    allowRepoCommands: Boolean(opts.allowRepoCommands),
    maxOutputBytes,
  });
  for (const w of depRes.warnings) loaded.warnings.push(w);

  const folderOrdered = orderUnitsWithFolderSplitting({
    units,
    autoUnitItems,
    memberMap: loaded.memberMap,
    hardEdges: depRes.hardEdges,
    softEdges: depRes.softEdges,
    fileHardEdges: depRes.fileHardEdges,
    fileSoftEdges: depRes.fileSoftEdges,
    cap,
  });
  const { sccs, effectiveEdges } = splitOversizedSccFileHunks({
    repoRoot,
    units,
    diffEntries,
    trunkTree,
    memberMap: loaded.memberMap,
    hardEdges: folderOrdered.hardEdges,
    softEdges: folderOrdered.softEdges,
    fileHardEdges: depRes.fileHardEdges,
    changedExportsByFile: depRes.changedExportsByFile,
    newFiles: depRes.newFiles,
    cap,
    lineMode,
    initialOrdered: folderOrdered,
  });
  const { slices, oversizedUnits, oversizedSccs, mixedStrictSccs } = packSccsIntoSlices(
    sccs, units, effectiveEdges, cap, cutMode, mergeBase, trunkSha,
  );
  attachTestsToPlannedSlices({
    repoRoot, slices, memberMap: loaded.memberMap, testGlobs: loaded.config.paths.test_globs,
    ciGlobs: ciParityGlobs, floatingTests: toFloatingMeta(floatingTests), trunkTree, allCiParityFiles,
    changedParityFiles, cap, cutMode,
    buildCut: (present, deleted, parts) => buildCutRecipe(cutMode, mergeBase, trunkSha, present, deleted, parts),
  });

  const requireParity = Boolean(loaded.config.ci_parity) && loaded.config.ci_parity?.require_per_slice !== false;
  const sliceTouchesSource = (s: SliceSpec) =>
    s.source_lines > 0 ||
    s.members.some((m) => !m.startsWith('tests:')) &&
      [...s.files, ...s.deleted_files].some((f) => isCountedSourcePath(f, loaded.config.paths));
  const missingParitySlices = requireParity
    ? slices.filter((s) => sliceTouchesSource(s) && s.parity_files.length === 0).map((s) => s.id)
    : [];

  const result: PlanResult = {
    merge_base: mergeBase,
    base_is_ancestor_of_trunk: baseIsAnc,
    line_count_mode: lineMode,
    cap_source_lines: cap,
    dep_order: depRes.mode,
    total_source_lines: totalSourceLines,
    total_excluded_lines: totalExcludedLines,
    slices,
    oversized_units: oversizedUnits,
    oversized_sccs: oversizedSccs,
    ...(mixedStrictSccs.length > 0 ? { mixed_strict_sccs: mixedStrictSccs } : {}),
    missing_parity_slices: missingParitySlices,
    uncountable_sources: uncountableSources.sort(),
    ...(depRes.warnings.length > 0 ? { warnings: depRes.warnings } : {}),
  };

  if (opts.writePath) {
    const resolved = path.resolve(opts.writePath);
    const parent = path.dirname(resolved);
    if (!fs.existsSync(parent)) {
      assertNoUserSymlinks(parent);
      fs.mkdirSync(parent, { recursive: true });
    }
    const safeTarget = assertNoUserSymlinks(resolved);
    atomicWriteSync(safeTarget, serializePlanForDisk(result, { publicSafe: opts.publicSafe, repoRoot }), { mode: 0o600 });
    result.written_path = safeTarget;
  }

  if (uncountableSources.length > 0) throw new PortError('PORT_SLICE_UNCOUNTABLE_SOURCE', 'uncountable binary source file(s): ' + uncountableSources.join(', '), { gateResult: result });
  if (mixedStrictSccs.length > 0) {
    const desc = mixedStrictSccs.map((s) => '[' + s.members.join(', ') + '] (break ' + s.cycle_break.from + ' -> ' + s.cycle_break.to + ')').join('; ');
    throw new PortError('PORT_SLICE_STRICT_MIXED', 'dependency cycle(s) cross the strict/non-strict boundary: ' + desc, { gateResult: result });
  }
  if (oversizedSccs.length > 0) throw new PortError('PORT_SLICE_SCC_OVERSIZED', oversizedSccs.length + ' dependency cycle(s) exceed ' + cap + ' source lines', { gateResult: result });
  if (oversizedUnits.length > 0) throw new PortError('PORT_SLICE_OVERSIZED', oversizedUnits.map((u) => u.id + '=' + u.source_lines).join(', ') + ' exceed cap ' + cap, { gateResult: result });
  if (missingParitySlices.length > 0) throw new PortError('PORT_SLICE_MISSING_PARITY', 'slice(s) missing CI-run parity files: ' + missingParitySlices.join(', '), { gateResult: result });
  return result;
}
