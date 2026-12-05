import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteSync } from '../fs-atomic';
import { assertNoUserSymlinks } from '../safe-report-root';
import { assertAdapterSucceeded, resolveMaxOutputBytes, runAdapterCommand } from './exec';
import {
  countBlobLines,
  diffNumstatAndRaw,
  isAncestor,
  listMergeBases,
  listTreeEntries,
  matchesAnyGlob,
  revParse,
} from './git';
import {
  PortError,
  type GitDiffEntry,
  type LineCountMode,
  type LoadedPortConfig,
  type MemberMapEntry,
  type OversizedScc,
  type PlanResult,
  type PortPathsConfig,
  type SliceSpec,
  type SliceUnit,
} from './types';

const DEFAULT_LOCKFILE_GLOBS = [
  '**/Cargo.lock',
  '**/bun.lock',
  '**/bun.lockb',
  '**/package-lock.json',
  '**/pnpm-lock.yaml',
  '**/yarn.lock',
  '**/poetry.lock',
  '**/uv.lock',
  '**/go.sum',
  'Cargo.lock',
  'bun.lock',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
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

function isCountedSourcePath(p: string, pathsCfg: PortPathsConfig): boolean {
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
  blobLineCounter?: (oid: string) => number,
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
  const countedSource = (inSourceScope && !excluded) || (oldCountedSource && !excluded);
  const uncountableBinarySource =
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
    lines = Math.max(lines, blobLineCounter(entry.newOid));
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

function tarjanScc(nodes: string[], deps: Map<string, Set<string>>): string[][] {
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

function topoOrderSccs(sccs: string[][], deps: Map<string, Set<string>>): string[][] {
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

function shellQuote(arg: string): string {
  if (/^[a-zA-Z0-9._/@:-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function buildCutRecipe(
  cutMode: 'base_ancestor_of_trunk' | 'diverged_3way',
  mergeBase: string,
  trunkRef: string,
  presentFiles: string[],
  deletedFiles: string[],
): string[] {
  if (cutMode === 'base_ancestor_of_trunk') {
    const cmds: string[] = [];
    if (presentFiles.length > 0) {
      cmds.push(`git --literal-pathspecs restore --source=${shellQuote(trunkRef)} --staged --worktree -- ${presentFiles.map(shellQuote).join(' ')}`);
    }
    if (deletedFiles.length > 0) {
      cmds.push(`git --literal-pathspecs rm -- ${deletedFiles.map(shellQuote).join(' ')}`);
    }
    return cmds;
  }
  const allPaths = [...new Set([...presentFiles, ...deletedFiles])].sort();
  if (allPaths.length === 0) return [];
  return [
    `git --literal-pathspecs diff --binary ${mergeBase.slice(0, 12)} ${shellQuote(trunkRef)} -- ${allPaths.map(shellQuote).join(' ')} | git apply --3way`,
  ];
}

async function resolveAdapterDeps(
  loaded: LoadedPortConfig,
  repoRoot: string,
  unitIds: ReadonlySet<string>,
  opts: { allowRepoCommands: boolean; maxOutputBytes: number },
): Promise<{ edges: Map<string, Set<string>>; mode: PlanResult['dep_order']; warning?: string }> {
  const edges = new Map<string, Set<string>>();
  for (const id of unitIds) edges.set(id, new Set());
  let staticCount = 0;
  for (const m of loaded.memberMap) {
    if (!unitIds.has(m.id)) continue;
    for (const dep of m.depends_on ?? []) {
      if (unitIds.has(dep) && dep !== m.id) {
        edges.get(m.id)!.add(dep);
        staticCount++;
      }
    }
  }

  const depsCmd = loaded.config.commands?.deps_cmd;
  if (!depsCmd) {
    return { edges, mode: staticCount > 0 ? 'static' : 'none' };
  }
  if (!opts.allowRepoCommands) {
    return {
      edges,
      mode: 'partial_no_exec',
      warning: 'commands.deps_cmd is configured but --allow-repo-commands was not passed; using static dependency edges only (dep_order=partial_no_exec)',
    };
  }
  const run = await runAdapterCommand({
    name: 'commands.deps_cmd',
    spec: depsCmd,
    cwd: repoRoot,
    allowRepoCommands: true,
    configProvenance: loaded.trust === 'base' ? 'base' : 'candidate',
    vars: { base: loaded.baseSha, trunk: loaded.trunkSha ?? loaded.trunkRef },
    envPassthrough: loaded.config.commands?.env_passthrough,
    timeoutMs: loaded.config.commands?.timeout_ms,
    maxOutputBytes: opts.maxOutputBytes,
  });
  assertAdapterSucceeded('commands.deps_cmd', run, opts.maxOutputBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(run.stdoutRaw.toString('utf8'));
  } catch (err) {
    throw new PortError('PORT_ADAPTER_FAILED', `commands.deps_cmd returned invalid JSON: ${(err as Error).message}`);
  }
  if (parsed && typeof parsed === 'object') {
    const rec = parsed as Record<string, unknown>;
    if (Array.isArray(rec.edges)) {
      for (const e of rec.edges) {
        if (e && typeof e === 'object') {
          const from = String((e as Record<string, unknown>).from ?? '');
          const to = String((e as Record<string, unknown>).to ?? '');
          if (unitIds.has(from) && unitIds.has(to) && from !== to) edges.get(from)!.add(to);
        }
      }
    }
    if (rec.nodes && typeof rec.nodes === 'object' && !Array.isArray(rec.nodes)) {
      for (const [id, info] of Object.entries(rec.nodes as Record<string, unknown>)) {
        if (!unitIds.has(id) || !info || typeof info !== 'object') continue;
        const depsArr = (info as Record<string, unknown>).depends_on;
        if (Array.isArray(depsArr)) {
          for (const d of depsArr) {
            const dep = String(d);
            if (unitIds.has(dep) && dep !== id) edges.get(id)!.add(dep);
          }
        }
      }
    }
  }
  return { edges, mode: 'full' };
}

function findParityFilesForUnit(
  unit: SliceUnit,
  memberMap: readonly MemberMapEntry[],
  allCiParityFiles: readonly string[],
  changedParityFiles: ReadonlySet<string>,
): string[] {
  const matched = new Set<string>();
  const baseUnitId = unit.id.endsWith(':strict') ? unit.id.slice(0, -':strict'.length) : unit.id;
  const member = memberMap.find((m) => m.id === baseUnitId);
  if (member?.parity_files) {
    for (const pf of member.parity_files) {
      if (allCiParityFiles.length === 0 || allCiParityFiles.includes(pf) || changedParityFiles.has(pf)) {
        matched.add(pf);
      }
    }
  }
  for (const f of unit.files) {
    if (changedParityFiles.has(f)) matched.add(f);
  }
  if (matched.size === 0 && member === undefined) {
    const prefix = unit.id.startsWith('dir:') ? unit.id.slice(4) : unit.id;
    const stem = prefix.split('/').pop() ?? '';
    for (const pf of allCiParityFiles) {
      if (stem && pf.toLowerCase().includes(stem.toLowerCase())) matched.add(pf);
    }
  }
  return [...matched].sort();
}

function collectSliceUnits(
  repoRoot: string,
  diffEntries: readonly GitDiffEntry[],
  loaded: LoadedPortConfig,
  lineMode: LineCountMode,
  allCiParityFiles: readonly string[],
  changedParityFiles: ReadonlySet<string>,
): { units: Map<string, SliceUnit>; uncountableSources: string[]; totalSourceLines: number; totalExcludedLines: number } {
  const units = new Map<string, SliceUnit>();
  const uncountableSources: string[] = [];
  let totalSourceLines = 0;
  let totalExcludedLines = 0;
  const countLines = (oid: string) => countBlobLines(repoRoot, oid);

  for (const entry of diffEntries) {
    const cls = classifyDiffEntry(entry, loaded.config.paths, lineMode, countLines);
    if (cls.uncountableBinarySource) uncountableSources.push(entry.path);
    if (cls.countedSource) totalSourceLines += cls.lines;
    else if (cls.excluded) totalExcludedLines += cls.lines;
    const member =
      matchMemberForFile(entry.path, loaded.memberMap) ??
      (entry.oldPath && entry.status.startsWith('R') ? matchMemberForFile(entry.oldPath, loaded.memberMap) : null);
    const carryExcluded =
      cls.excluded &&
      (Boolean(member) ||
        matchesAnyGlob(entry.path, loaded.config.paths.port_paths) ||
        matchesAnyGlob(entry.path, loaded.config.paths.port_named_globs));
    if (!cls.countedSource && !cls.strict && !changedParityFiles.has(entry.path) && !carryExcluded) continue;

    const baseUnitId = member ? member.id : directoryGroupId(entry.path);
    const splitStrict = cls.strict && !member?.strict;
    const unitId = splitStrict ? `${baseUnitId}:strict` : baseUnitId;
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
  for (const u of units.values()) {
    u.files.sort();
    u.deleted_files.sort();
    u.parity_files = findParityFilesForUnit(u, loaded.memberMap, allCiParityFiles, changedParityFiles);
  }
  return { units, uncountableSources, totalSourceLines, totalExcludedLines };
}

function packSccsIntoSlices(
  sccs: readonly string[][],
  units: ReadonlyMap<string, SliceUnit>,
  edges: ReadonlyMap<string, Set<string>>,
  cap: number,
  cutMode: SliceSpec['cut_mode'],
  mergeBase: string,
  trunkRef: string,
): { slices: SliceSpec[]; oversizedUnits: PlanResult['oversized_units']; oversizedSccs: OversizedScc[] } {
  const oversizedUnits: PlanResult['oversized_units'] = [];
  const oversizedSccs: OversizedScc[] = [];
  for (const comp of sccs) {
    const compLines = comp.reduce((s, id) => s + (units.get(id)?.source_lines ?? 0), 0);
    if (comp.length > 1 && compLines > cap) {
      const sortedByLines = [...comp].sort((a, b) => (units.get(a)?.source_lines ?? 0) - (units.get(b)?.source_lines ?? 0));
      const from = sortedByLines[0]!;
      const to = [...(edges.get(from) ?? [])].find((d) => comp.includes(d)) ?? sortedByLines[1]!;
      oversizedSccs.push({
        members: comp,
        source_lines: compLines,
        cap_source_lines: cap,
        cycle_break: { from, to, suggestion: `extract a thin shared interface between "${from}" and "${to}" to break the cycle before slicing` },
      });
    } else if (comp.length === 1 && compLines > cap) {
      oversizedUnits.push({ id: comp[0]!, source_lines: compLines, cap_source_lines: cap });
    }
  }

  const slices: SliceSpec[] = [];
  const memberToSlice = new Map<string, string>();
  let curMembers: string[] = [];
  let curFiles: string[] = [];
  let curDeleted: string[] = [];
  let curLines = 0;
  let curExcluded = 0;
  let curStrict = false;
  let curStrictReasons = new Set<string>();
  let curParity = new Set<string>();

  const flushSlice = () => {
    if (curMembers.length === 0) return;
    const idx = slices.length + 1;
    const id = `slice-${String(idx).padStart(2, '0')}`;
    const depSliceSet = new Set<string>();
    for (const m of curMembers) {
      for (const dep of edges.get(m) ?? []) {
        const depSlice = memberToSlice.get(dep);
        if (depSlice && depSlice !== id) depSliceSet.add(depSlice);
      }
    }
    const present = [...new Set(curFiles)].sort();
    const deleted = [...new Set(curDeleted)].sort();
    slices.push({
      index: idx, id, members: [...curMembers], files: present, deleted_files: deleted,
      source_lines: curLines, excluded_lines: curExcluded, strict: curStrict,
      strict_reasons: [...curStrictReasons].sort(), depends_on_slices: [...depSliceSet].sort(),
      parity_files: [...curParity].sort(), cut_mode: cutMode,
      cut_commands: buildCutRecipe(cutMode, mergeBase, trunkRef, present, deleted),
    });
    for (const m of curMembers) memberToSlice.set(m, id);
    curMembers = []; curFiles = []; curDeleted = []; curLines = 0; curExcluded = 0;
    curStrict = false; curStrictReasons = new Set(); curParity = new Set();
  };

  for (const comp of sccs) {
    const compLines = comp.reduce((s, id) => s + (units.get(id)?.source_lines ?? 0), 0);
    const compStrict = comp.some((id) => units.get(id)?.strict);
    if (curMembers.length > 0 && (curLines + compLines > cap || curStrict || compStrict)) flushSlice();
    for (const id of comp) {
      const u = units.get(id)!;
      curMembers.push(id); curFiles.push(...u.files); curDeleted.push(...u.deleted_files);
      curLines += u.source_lines; curExcluded += u.excluded_lines;
      if (u.strict) { curStrict = true; u.strict_reasons.forEach((r) => curStrictReasons.add(r)); }
      u.parity_files.forEach((pf) => curParity.add(pf));
    }
    if (curStrict || curLines >= cap) flushSlice();
  }
  flushSlice();
  return { slices, oversizedUnits, oversizedSccs };
}

export interface RunPlanOpts {
  repoRoot: string;
  loaded: LoadedPortConfig;
  capOverride?: number;
  lineCountModeOverride?: LineCountMode;
  allowRepoCommands?: boolean;
  maxOutputBytesOverride?: number;
  writePath?: string;
}

export async function runPlan(opts: RunPlanOpts): Promise<PlanResult> {
  const { repoRoot, loaded } = opts;
  const trunkSha = loaded.trunkSha ?? revParse(repoRoot, loaded.trunkRef);
  const mergeBases = listMergeBases(repoRoot, loaded.baseSha, trunkSha);
  if (mergeBases.length === 0) {
    throw new PortError(
      'PORT_SHALLOW_CLONE',
      `no common merge-base found between ${loaded.baseRef} (${loaded.baseSha.slice(0, 12)}) and ${loaded.trunkRef} (${trunkSha.slice(0, 12)}); fetch full history before running plan`,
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

  const { units, uncountableSources, totalSourceLines, totalExcludedLines } = collectSliceUnits(
    repoRoot, diffEntries, loaded, lineMode, allCiParityFiles, changedParityFiles,
  );
  const unitIds = new Set(units.keys());
  const depRes = await resolveAdapterDeps(loaded, repoRoot, unitIds, {
    allowRepoCommands: Boolean(opts.allowRepoCommands),
    maxOutputBytes,
  });
  if (depRes.warning) loaded.warnings.push(depRes.warning);

  const sccs = topoOrderSccs(tarjanScc([...unitIds], depRes.edges), depRes.edges);
  const { slices, oversizedUnits, oversizedSccs } = packSccsIntoSlices(
    sccs, units, depRes.edges, cap, cutMode, mergeBase, trunkSha,
  );

  const requireParity = Boolean(loaded.config.ci_parity) && loaded.config.ci_parity?.require_per_slice !== false;
  const missingParitySlices = requireParity
    ? slices.filter((s) => s.source_lines > 0 && s.parity_files.length === 0).map((s) => s.id)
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
    missing_parity_slices: missingParitySlices,
    uncountable_sources: uncountableSources.sort(),
  };

  if (opts.writePath) {
    const resolved = path.resolve(opts.writePath);
    const parent = path.dirname(resolved);
    if (!fs.existsSync(parent)) {
      assertNoUserSymlinks(parent);
      fs.mkdirSync(parent, { recursive: true });
    }
    const safeTarget = assertNoUserSymlinks(resolved);
    atomicWriteSync(safeTarget, JSON.stringify(result, null, 2) + '\n');
    result.written_path = safeTarget;
  }

  if (uncountableSources.length > 0) {
    throw new PortError(
      'PORT_SLICE_UNCOUNTABLE_SOURCE',
      `uncountable binary source file(s): ${uncountableSources.join(', ')}`,
      { gateResult: result },
    );
  }
  if (oversizedSccs.length > 0) {
    throw new PortError(
      'PORT_SLICE_SCC_OVERSIZED',
      `${oversizedSccs.length} dependency cycle(s) exceed ${cap} source lines`,
      { gateResult: result },
    );
  }
  if (oversizedUnits.length > 0) {
    throw new PortError(
      'PORT_SLICE_OVERSIZED',
      `${oversizedUnits.map((u) => `${u.id}=${u.source_lines}`).join(', ')} exceed cap ${cap}`,
      { gateResult: result },
    );
  }
  if (missingParitySlices.length > 0) {
    throw new PortError(
      'PORT_SLICE_MISSING_PARITY',
      `slice(s) missing CI-run parity files: ${missingParitySlices.join(', ')}`,
      { gateResult: result },
    );
  }
  return result;
}
