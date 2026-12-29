import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteSync } from '../fs-atomic';
import { buildEdgesSeedPlan } from './edges-cmd';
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
import { extractNameLevelDiffEdges, type NameLevelDiffEdgesResult } from './name-deps';
import { packSccsIntoSlices } from './plan-pack';
import { splitOversizedSccFileHunks } from './plan-split';
import {
  buildCutRecipe,
  buildUnitFromClassified,
  collectStaticMemberEdges,
  expandUnitIds,
  orderUnitsWithFolderSplitting,
} from './plan-scc';
import { attachTestsToPlannedSlices, type FloatingTestMeta } from './test-attach';
import { enforceTestImportOrder } from './test-order';
import { computeMissingParitySlices, validateResumeSlicesInventory } from './verify-items';
import {
  PortError,
  type CommandSpec,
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

export const DEFAULT_LOCKFILE_GLOBS = [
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

export function matchMemberForFile(filePath: string, memberMap: readonly MemberMapEntry[]): MemberMapEntry | null {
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
  name: NameLevelDiffEdgesResult;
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
  return { hardEdges, softEdges, name: nameRes, edgeCount, warnings: nameRes.warnings };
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
  name?: NameLevelDiffEdgesResult;
  mode: PlanResult['dep_order'];
  warnings: string[];
}> {
  const unitIds = new Set(units.keys());
  const depsCmd = loaded.config.commands?.deps_cmd;
  if (!depsCmd) {
    const { hardEdges, softEdges, name, edgeCount, warnings } = mergeStaticAndNameDeps(
      loaded,
      repoRoot,
      trunkSha,
      diffEntries,
      trunkTree,
      units,
    );
    return { hardEdges, softEdges, name, mode: edgeCount > 0 ? 'static' : 'none', warnings };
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

/** Filters a raw git diff down to the exact migration inventory shared by static and exact-edge planners. */
export function filterMigrationEntries(
  repoRoot: string,
  diffEntries: readonly GitDiffEntry[],
  loaded: LoadedPortConfig,
  lineMode: LineCountMode,
): GitDiffEntry[] {
  const countLines = (oid: string) => countBlobLines(repoRoot, oid);
  const ciParityGlobs = loaded.config.ci_parity?.globs ?? [];
  const explicitMemberParity = new Set(loaded.memberMap.flatMap((m) => m.parity_files ?? []));
  const out: GitDiffEntry[] = [];
  for (const entry of diffEntries) {
    const cls = classifyDiffEntry(entry, loaded.config.paths, lineMode, countLines);
    const member =
      matchMemberForFile(entry.path, loaded.memberMap) ??
      (entry.oldPath && entry.status.startsWith('R') ? matchMemberForFile(entry.oldPath, loaded.memberMap) : null);
    const isTest = matchesAnyGlob(entry.path, loaded.config.paths.test_globs);
    const isParityOrDeclared = matchesAnyGlob(entry.path, ciParityGlobs) || explicitMemberParity.has(entry.path);
    const carryExcluded =
      cls.excluded &&
      (Boolean(member) ||
        matchesAnyGlob(entry.path, loaded.config.paths.port_paths) ||
        matchesAnyGlob(entry.path, loaded.config.paths.port_named_globs));
    if (cls.countedSource || cls.strict || isParityOrDeclared || isTest || carryExcluded) {
      out.push(entry);
    }
  }
  return out;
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
    out.set(p, { path: cls.entry.path, oldPath: cls.entry.oldPath, oldOid: cls.entry.oldOid, status: cls.entry.status, lines: cls.excluded ? cls.lines : 0 });
  }
  return out;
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
  capOverride?: number;
}): StaticPlanOutcome {
  const { repoRoot, loaded, mergeBase, trunkSha, diffEntries, trunkTree } = opts;
  const cap = opts.capOverride ?? loaded.limits.cap_source_lines;
  const lineMode = loaded.limits.line_count_mode;
  const ciParityGlobs = loaded.config.ci_parity?.globs ?? [];
  const allCiParityFiles = ciParityGlobs.length > 0
    ? [...trunkTree.keys()].filter((p) => matchesAnyGlob(p, ciParityGlobs)).sort()
    : [];
  const changedParityFiles = new Set(diffEntries.map((d) => d.path).filter((p) => matchesAnyGlob(p, ciParityGlobs)));
  const { units, autoUnitItems, floatingTests, uncountableSources } = collectSliceUnits(
    repoRoot, diffEntries, loaded, lineMode, changedParityFiles, cap,
  );
  const { hardEdges, softEdges, name, warnings } = mergeStaticAndNameDeps(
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
    fileHardEdges: name.fileHardEdges,
    fileSoftEdges: name.fileSoftEdges,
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
    name,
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
  const floatingMeta = toFloatingMeta(floatingTests);
  const buildCut = (present: string[], deleted: string[], parts?: readonly SliceFilePart[]) => buildCutRecipe(cutMode, mergeBase, trunkSha, present, deleted, parts);
  attachTestsToPlannedSlices({
    repoRoot, slices, memberMap: loaded.memberMap, testGlobs: loaded.config.paths.test_globs,
    ciGlobs: ciParityGlobs, floatingTests: floatingMeta, trunkTree, allCiParityFiles,
    changedParityFiles, cap, cutMode, buildCut,
  });
  enforceTestImportOrder({ repoRoot, slices, floatingTests: floatingMeta, diffEntries, trunkTree, removedNamesByFile: name.removedNamesByFile, buildCut });
  return { ok: true, slices, warnings };
}

export interface RunPlanOpts {
  repoRoot: string;
  loaded: LoadedPortConfig;
  capOverride?: number;
  lineCountModeOverride?: LineCountMode;
  allowRepoCommands?: boolean;
  maxOutputBytesOverride?: number;
  edgesCmdOverride?: CommandSpec;
  writePath?: string;
  publicSafe?: boolean;
  resumePlanPath?: string;
  postProcess?: (
    plan: PlanResult,
    ctx: { repoRoot: string; loaded: LoadedPortConfig; mergeBase: string; trunkSha: string; diffEntries: readonly GitDiffEntry[]; cutMode: SliceSpec['cut_mode']; trunkTree: ReadonlyMap<string, TreeEntry> },
    writeCheckpoint: (plan: PlanResult) => void,
  ) => Promise<PlanResult>;
}

function writePlanFile(writePath: string, result: PlanResult, opts: { publicSafe?: boolean; repoRoot: string }): string {
  const resolved = path.resolve(writePath);
  const parent = path.dirname(resolved);
  if (!fs.existsSync(parent)) {
    assertNoUserSymlinks(parent);
    fs.mkdirSync(parent, { recursive: true });
  }
  const safeTarget = assertNoUserSymlinks(resolved);
  atomicWriteSync(safeTarget, serializePlanForDisk(result, opts), { mode: 0o600 });
  return safeTarget;
}

function canonicalCommandSpec(spec: CommandSpec | undefined): Record<string, unknown> | null {
  if (!spec) return null;
  const env = spec.env
    ? Object.fromEntries(Object.entries(spec.env).sort(([a], [b]) => a.localeCompare(b)))
    : null;
  return { argv: spec.argv, cwd: spec.cwd ?? null, env, bun_config: spec.bun_config ?? null };
}

export function computeVerifyConfigSha(loaded: LoadedPortConfig, lineMode: LineCountMode, edgesCmdOverride?: CommandSpec): string {
  const cmds = loaded.config.commands;
  const envPassthrough = [...(cmds?.env_passthrough ?? [])].sort();
  const envPassthroughHashes = Object.fromEntries(
    envPassthrough.map((name) => [name, process.env[name] === undefined ? null : crypto.createHash('sha256').update(process.env[name]!).digest('hex')]),
  );
  const effectiveEdges = edgesCmdOverride ?? cmds?.edges_cmd;
  const payload = {
    trust: loaded.trust,
    line_count_mode: lineMode,
    verify_scope: cmds?.verify_scope ?? 'all',
    env_passthrough: envPassthrough,
    env_passthrough_hashes: envPassthroughHashes,
    setup_cmd: canonicalCommandSpec(cmds?.setup_cmd),
    ...(effectiveEdges ? { edges_cmd: canonicalCommandSpec(effectiveEdges) } : {}),
    verify_cmd: canonicalCommandSpec(cmds?.verify_cmd),
    smoke_cmd: canonicalCommandSpec(cmds?.smoke_cmd),
    paths: {
      port_paths: loaded.config.paths.port_paths,
      port_named_globs: loaded.config.paths.port_named_globs ?? [],
      shared_paths: loaded.config.paths.shared_paths ?? [],
      test_globs: loaded.config.paths.test_globs ?? [],
      fixture_globs: loaded.config.paths.fixture_globs ?? [],
      lockfile_globs: loaded.config.paths.lockfile_globs ?? [],
      strict_globs: loaded.config.paths.strict_globs ?? [],
      binary_source_allow_globs: loaded.config.paths.binary_source_allow_globs ?? [],
    },
    ...(loaded.config.plan_hints ? { plan_hints: loaded.config.plan_hints } : {}),
    ...(loaded.memberMap.length > 0
      ? {
          member_map: loaded.memberMap.map((m) => ({
            id: m.id,
            paths: [...m.paths].sort(),
            depends_on: [...(m.depends_on ?? [])].sort(),
            strict: Boolean(m.strict),
            parity_files: [...(m.parity_files ?? [])].sort(),
          })),
        }
      : {}),
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function loadResumeSlices(
  resumePath: string,
  expect: { mergeBase: string; trunkSha: string; cap: number; lineMode: LineCountMode; verifyConfigSha: string; expectedSlices: readonly SliceSpec[]; trunkTree: ReadonlyMap<string, TreeEntry> },
): SliceSpec[] {
  let parsed: PlanResult;
  try {
    parsed = JSON.parse(fs.readFileSync(path.resolve(resumePath), 'utf8')) as PlanResult;
  } catch (err) {
    throw new PortError('PORT_USAGE', '--verify-resume could not read ' + resumePath + ': ' + (err as Error).message);
  }
  if (!parsed || !Array.isArray(parsed.slices) || parsed.merge_base !== expect.mergeBase || parsed.trunk_sha !== expect.trunkSha || parsed.cap_source_lines !== expect.cap || parsed.line_count_mode !== expect.lineMode) {
    throw new PortError('PORT_USAGE', '--verify-resume plan was made for a different merge base, trunk commit, cap, or line-count mode; run plan --verify without it');
  }
  const claimsVerified = parsed.slices.some((s) => s.verification === 'verified' || Boolean(s.verified_tree));
  if ((claimsVerified || parsed.verify !== undefined) && parsed.verify?.config_sha !== expect.verifyConfigSha) {
    throw new PortError('PORT_USAGE', '--verify-resume plan was made with a different verification config (verify_cmd, smoke_cmd, setup_cmd, or scope); run plan --verify without it');
  }
  validateResumeSlicesInventory(parsed.slices, expect.expectedSlices, expect.trunkTree);
  return parsed.slices;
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

  const diffEntries = diffNumstatAndRaw(repoRoot, mergeBase, trunkSha, { minimal: true });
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
  const effectiveEdgesCmd = opts.edgesCmdOverride ?? loaded.config.commands?.edges_cmd;
  const runViaEdgesCmd = Boolean(effectiveEdgesCmd && opts.allowRepoCommands && opts.postProcess);
  const hasOverCapPlan = (p: PlanResult): boolean =>
    p.oversized_sccs.length > 0 || p.oversized_units.length > 0 || p.slices.some((s) => s.source_lines > p.cap_source_lines);
  const checkpoint = (p: PlanResult): void => {
    if (opts.writePath && !hasOverCapPlan(p)) {
      p.written_path = writePlanFile(opts.writePath, p, { publicSafe: opts.publicSafe, repoRoot });
    }
  };
  let result: PlanResult;
  if (runViaEdgesCmd) {
    const scopedEntries = filterMigrationEntries(repoRoot, diffEntries, loaded, lineMode);
    result = buildEdgesSeedPlan(scopedEntries, { mergeBase, trunkSha, baseIsAnc, lineMode, cap, totalSourceLines, totalExcludedLines, uncountableSources, cutMode });
  } else {
    const depRes = await resolveAdapterDeps(loaded, repoRoot, trunkSha, diffEntries, trunkTree, units, { allowRepoCommands: Boolean(opts.allowRepoCommands), maxOutputBytes });
    const planWarnings = [...depRes.warnings];
    let depMode: PlanResult['dep_order'] = depRes.mode;
    if (effectiveEdgesCmd && !opts.allowRepoCommands) {
      planWarnings.push('commands.edges_cmd is configured but --allow-repo-commands was not passed; using static dependency edges only (dep_order=partial_no_exec)');
      depMode = 'partial_no_exec';
    }
    for (const w of planWarnings) loaded.warnings.push(w);
    const folderOrdered = orderUnitsWithFolderSplitting({ units, autoUnitItems, memberMap: loaded.memberMap, hardEdges: depRes.hardEdges, softEdges: depRes.softEdges, fileHardEdges: depRes.name?.fileHardEdges, fileSoftEdges: depRes.name?.fileSoftEdges, cap });
    const { sccs, effectiveEdges } = splitOversizedSccFileHunks({ repoRoot, units, diffEntries, trunkTree, memberMap: loaded.memberMap, hardEdges: folderOrdered.hardEdges, softEdges: folderOrdered.softEdges, name: depRes.name, cap, lineMode, initialOrdered: folderOrdered });
    const { slices, oversizedUnits, oversizedSccs, mixedStrictSccs } = packSccsIntoSlices(sccs, units, effectiveEdges, cap, cutMode, mergeBase, trunkSha);
    const floatingMeta = toFloatingMeta(floatingTests);
    const buildCut = (present: string[], deleted: string[], parts?: readonly SliceFilePart[]) => buildCutRecipe(cutMode, mergeBase, trunkSha, present, deleted, parts);
    attachTestsToPlannedSlices({ repoRoot, slices, memberMap: loaded.memberMap, testGlobs: loaded.config.paths.test_globs, ciGlobs: ciParityGlobs, floatingTests: floatingMeta, trunkTree, allCiParityFiles, changedParityFiles, cap, cutMode, buildCut });
    enforceTestImportOrder({ repoRoot, slices, floatingTests: floatingMeta, diffEntries, trunkTree, removedNamesByFile: depRes.name?.removedNamesByFile, buildCut });
    for (const s of slices) Object.assign(s, { verification: 'unverified', ready_to_cut: false });
    result = {
      plan_status: 'draft', merge_base: mergeBase, trunk_sha: trunkSha, base_is_ancestor_of_trunk: baseIsAnc, line_count_mode: lineMode, cap_source_lines: cap, dep_order: depMode,
      total_source_lines: totalSourceLines, total_excluded_lines: totalExcludedLines, slices, oversized_units: oversizedUnits, oversized_sccs: oversizedSccs,
      ...(mixedStrictSccs.length > 0 ? { mixed_strict_sccs: mixedStrictSccs } : {}), missing_parity_slices: computeMissingParitySlices(slices, loaded, isCountedSourcePath),
      uncountable_sources: uncountableSources.sort(), ...(planWarnings.length > 0 ? { warnings: planWarnings } : {}),
    };
  }
  if (uncountableSources.length > 0) throw new PortError('PORT_SLICE_UNCOUNTABLE_SOURCE', 'uncountable binary source file(s): ' + uncountableSources.join(', '), { gateResult: result });
  if ((result.mixed_strict_sccs?.length ?? 0) > 0) {
    const desc = result.mixed_strict_sccs!.map((s) => '[' + s.members.join(', ') + '] (break ' + s.cycle_break.from + ' -> ' + s.cycle_break.to + ')').join('; ');
    throw new PortError('PORT_SLICE_STRICT_MIXED', 'dependency cycle(s) cross the strict/non-strict boundary: ' + desc, { gateResult: result });
  }
  if (result.oversized_sccs.length > 0) throw new PortError('PORT_SLICE_SCC_OVERSIZED', result.oversized_sccs.length + ' dependency cycle(s) exceed ' + cap + ' source lines', { gateResult: result });
  if (result.oversized_units.length > 0) throw new PortError('PORT_SLICE_OVERSIZED', result.oversized_units.map((u) => u.id + '=' + u.source_lines).join(', ') + ' exceed cap ' + cap, { gateResult: result });

  if (opts.resumePlanPath) {
    result.slices = loadResumeSlices(opts.resumePlanPath, { mergeBase, trunkSha, cap, lineMode, verifyConfigSha: computeVerifyConfigSha(loaded, lineMode, effectiveEdgesCmd), expectedSlices: result.slices, trunkTree });
  }
  if (opts.postProcess) {
    try {
      result = await opts.postProcess(result, { repoRoot, loaded, mergeBase, trunkSha, diffEntries, cutMode, trunkTree }, checkpoint);
    } catch (err) {
      if (err instanceof PortError && err.gateResult && opts.writePath) checkpoint(err.gateResult as PlanResult);
      throw err;
    }
  }
  const missingParitySlices = computeMissingParitySlices(result.slices, loaded, isCountedSourcePath);
  result.missing_parity_slices = missingParitySlices;
  if (missingParitySlices.length > 0) throw new PortError('PORT_SLICE_MISSING_PARITY', 'slice(s) missing CI-run parity files: ' + missingParitySlices.join(', '), { gateResult: result });
  checkpoint(result);
  return result;
}
