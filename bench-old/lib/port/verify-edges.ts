/**
 * Exact-edge bottom-up slice planner powered by `commands.edges_cmd`.
 * Builds the atom dependency graph from exact analyzer edges, refines only oversized
 * cycles down to safe statement boundaries, packs cumulative slices under the fixed
 * source-line cap (counted identically to `check-slice`), and verifies each slice
 * when `--verify` is enabled.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runEdgesCmd } from './edges-cmd';
import { assertRepoCommandsAllowed, assertSafeCandidateCiEvent, registerCleanupHook } from './exec';
import { createPrivateWorktree, diffNumstatAndRaw, listTreeEntries, matchesAnyGlob } from './git';
import { computeVerifyConfigSha, filterMigrationEntries, isCountedSourcePath, matchMemberForFile } from './plan';
import { PortError, type CommandSpec, type PlanResult, type PlanVerifySummary } from './types';
import type { PlanPostContext, VerifyPlanOpts } from './verify';
import { checkVerifyCommandWarnings, formatStructuredWarning } from './verify-cmd-check';
import {
  applyRefinement,
  atomCarries,
  initialAtoms,
  loadAtomFiles,
  mayCut,
  orderedGroups,
  projectExactEdges,
  refineAtom,
  type Atom,
} from './verify-atoms';
import {
  addContractImplementationOrder,
  bisectSlice,
  ensureSetup,
  keyOf,
  learnFromFailure,
  linesOf,
  recordNote,
  runChecks,
  sliceNo,
  toOversizedSccs,
  unitsOf,
  type EdgeRun,
  type Prepared,
} from './verify-edges-repair';
import { computeMissingParitySlices, markReadiness, overCapSlicesWarning, rebindSliceParityFiles } from './verify-items';
import {
  buildSpecs,
  cleanUntrackedPreserving,
  entryInfo,
  gitIn,
  materializeAtoms,
  measureTrees,
  replayVerified,
  type SliceWork,
} from './verify-slices';
import { encodeGitPathspecsZ } from './git';

const MAX_LEARN_ROUNDS = 4;
const MAX_BISECTS = 3;
const CUT_SHARE = 0.15;

interface Graph {
  groups: Atom[][];
  deps: Array<Set<number>>;
  unblocks: number[];
  edges: Map<Atom, Set<Atom>>;
  exactPairs: Set<string>;
}

function poolOrder(a: Atom, b: Atom): number {
  return a.file.rank - b.file.rank || a.file.path.localeCompare(b.file.path) || (a.chunks[0] ?? 0) - (b.chunks[0] ?? 0);
}

function isMixedStrict(group: readonly Atom[]): boolean {
  if (group.length < 2) return false;
  const first = group[0]!.file.info.strict;
  return group.some((a) => a.file.info.strict !== first);
}

function cutBusiestInGroups(
  targets: readonly Atom[][],
  edges: ReadonlyMap<Atom, ReadonlySet<Atom>>,
  cap: number,
): Map<Atom, Atom[]> {
  const cut = new Map<Atom, Atom[]>();
  for (const g of targets) {
    const inside = new Set(g);
    const ties = new Map<Atom, number>();
    for (const a of g) {
      for (const b of edges.get(a) ?? []) {
        if (!inside.has(b)) continue;
        ties.set(a, (ties.get(a) ?? 0) + 1);
        ties.set(b, (ties.get(b) ?? 0) + 1);
      }
    }
    const ranked = g
      .filter((a) => a.kind === 'chunks' && a.chunks.length > 1 && a.level < 2 && mayCut(a, cap))
      .sort((a, b) => (ties.get(b) ?? 0) - (ties.get(a) ?? 0) || b.lines - a.lines || poolOrder(a, b));
    const quota = Math.max(1, Math.ceil(ranked.length * CUT_SHARE));
    let taken = 0;
    for (const a of ranked) {
      if (taken >= quota) break;
      const parts = refineAtom(a);
      if (!parts) continue;
      cut.set(a, parts);
      taken += 1;
    }
  }
  return cut;
}

function separateLearnedCycleAtoms(bad: readonly Atom[][], cap: number): Map<Atom, Atom[]> {
  const cut = new Map<Atom, Atom[]>();
  for (const g of bad) {
    const inside = new Set(g);
    for (const a of g) {
      if (cut.has(a) || a.kind !== 'chunks' || a.chunks.length < 2 || a.level >= 2 || !mayCut(a, cap)) continue;
      const syms = new Set<string>();
      for (const [need, reason] of a.needs) {
        if (inside.has(need) && reason !== '' && !reason.startsWith('hint:')) syms.add(reason);
      }
      if (syms.size === 0) continue;
      const parts = refineAtom(a);
      if (!parts) continue;
      if ([...syms].some((sym) => parts.some((p) => atomCarries(p, sym)) && parts.some((p) => !atomCarries(p, sym)))) {
        cut.set(a, parts);
      }
    }
  }
  return cut;
}

function relaxContradictedOneWayEdges(run: EdgeRun, bad: readonly Atom[][], exactPairs: ReadonlySet<string>): boolean {
  if (!run.verify || run.verifiedBreaks.size === 0) return false;
  let relaxed = false;
  for (const g of bad) {
    for (const u of g) {
      for (const v of g) {
        if (u === v || u.file === v.file) continue;
        const forward = u.id + '->' + v.id;
        const reverse = v.id + '->' + u.id;
        if (!run.verifiedBreaks.has(forward) || run.verifiedBreaks.has(reverse)) continue;
        if (!exactPairs.has(v.id + ':' + u.id) || exactPairs.has(u.id + ':' + v.id)) continue;
        if (!run.ignoredOneWayEdges.has(reverse)) {
          run.ignoredOneWayEdges.add(reverse);
          relaxed = true;
        }
      }
    }
  }
  if (relaxed) {
    run.opts.log?.('verify: relaxed one-way exact edge(s) contradicted by failing pending-file verification diagnostics');
  }
  return relaxed;
}

function buildExactGraph(run: EdgeRun): Graph {
  for (;;) {
    run.pool.sort(poolOrder);
    const { edges, exactPairs } = projectExactEdges(run.pool, run.rawEdges, run.ignoredOneWayEdges);
    const groups = orderedGroups(run.pool, edges);
    const bad = groups.filter((g) => linesOf(g) > run.cap || isMixedStrict(g));
    const sepCut = separateLearnedCycleAtoms(bad, run.cap);
    if (sepCut.size > 0) {
      run.pool = applyRefinement(run.pool, sepCut);
      recordNote(
        run,
        'split',
        [...sepCut.keys()],
        'separated learned dependency inside cycle over cap ' + run.cap + ' into ' + [...sepCut.values()].reduce((n, p) => n + p.length, 0) + ' pieces',
      );
      continue;
    }
    if (relaxContradictedOneWayEdges(run, bad, exactPairs)) continue;
    let forgotAny = false;
    for (const g of bad) {
      const inside = new Set(g);
      for (const a of g) {
        for (const [need, reason] of [...a.needs]) {
          if (inside.has(need) && !reason.startsWith('hint:')) {
            a.needs.delete(need);
            forgotAny = true;
          }
        }
      }
    }
    if (forgotAny) {
      run.opts.log?.('verify: forgot learned intra-cycle order that fused an SCC past cap ' + run.cap + '; exact edges preserved');
      continue;
    }
    const cut = cutBusiestInGroups(bad, edges, run.cap);
    if (cut.size > 0) {
      run.pool = applyRefinement(run.pool, cut);
      recordNote(
        run,
        'split',
        [...cut.keys()],
        'exact-edge cycle over cap ' + run.cap + '; cut into ' + [...cut.values()].reduce((n, p) => n + p.length, 0) + ' pieces',
      );
      continue;
    }
    const mixed = groups.filter(isMixedStrict);
    if (mixed.length > 0) {
      const desc = mixed.slice(0, 4).map((g) => '[' + g.slice(0, 5).map(keyOf).join(', ') + ']').join('; ');
      throw new PortError('PORT_SLICE_STRICT_MIXED', 'dependency cycle(s) cross the strict/non-strict boundary: ' + desc);
    }
    const groupOf = new Map<Atom, number>();
    groups.forEach((g, i) => g.forEach((a) => groupOf.set(a, i)));
    const deps = groups.map((g, i) => {
      const set = new Set<number>();
      for (const a of g) for (const b of edges.get(a) ?? []) if (groupOf.has(b) && groupOf.get(b) !== i) set.add(groupOf.get(b)!);
      return set;
    });
    const unblocks = groups.map(() => 0);
    for (let i = 0; i < groups.length; i += 1) {
      const weight = linesOf(groups[i]!) > 0 ? 1 : 0;
      if (weight === 0) continue;
      for (const dep of deps[i]!) unblocks[dep] = (unblocks[dep] ?? 0) + weight;
    }
    return { groups, deps, unblocks, edges, exactPairs };
  }
}

function packReady(
  run: EdgeRun,
  graph: Graph,
  filter?: { allowed?: ReadonlySet<unknown>; strict?: boolean },
): { groups: Atom[][]; strict: boolean } {
  const now = sliceNo(run);
  const usable = (g: readonly Atom[]): boolean =>
    g.every((a) => a.blockedUntil <= now && (!filter?.allowed || unitsOf(a).every((u) => filter.allowed!.has(u))));
  const groupStrict = (g: readonly Atom[]): boolean => g.some((a) => a.file.info.strict);

  const chooseStrict = (): boolean | null => {
    if (filter?.strict !== undefined) return filter.strict;
    for (const want of [false, true]) {
      for (let i = 0; i < graph.groups.length; i += 1) {
        const g = graph.groups[i]!;
        if (graph.deps[i]!.size === 0 && usable(g) && groupStrict(g) === want && linesOf(g) <= run.cap) return want;
      }
    }
    return null;
  };
  const strict = chooseStrict();
  if (strict === null) return { groups: [], strict: filter?.strict ?? false };

  const taken = new Set<number>();
  const out: Atom[][] = [];
  let total = 0;
  for (;;) {
    let best = -1;
    let bestScore = -1;
    let bestCost = Number.POSITIVE_INFINITY;
    for (let i = 0; i < graph.groups.length; i += 1) {
      if (taken.has(i)) continue;
      const g = graph.groups[i]!;
      if (groupStrict(g) !== strict || !usable(g)) continue;
      let ready = true;
      for (const dep of graph.deps[i]!) {
        if (!taken.has(dep)) {
          ready = false;
          break;
        }
      }
      if (!ready) continue;
      const cost = linesOf(g);
      if (total + cost > run.cap) continue;
      const score =
        cost === 0 ? 1_000_000 : (graph.unblocks[i] ?? 0) * 100 + Math.min(cost, run.cap) + (g.every((a) => a.level === 0) ? 10 : 0);
      if (best < 0 || score > bestScore || (score === bestScore && cost < bestCost)) {
        best = i;
        bestScore = score;
        bestCost = cost;
      }
    }
    if (best < 0) break;
    taken.add(best);
    total += linesOf(graph.groups[best]!);
    out.push(graph.groups[best]!);
  }
  return { groups: out, strict };
}

function prepareSlice(run: EdgeRun, groups: Atom[][]): Prepared {
  const evalPrefix = (n: number): Prepared => {
    const kept = groups.slice(0, n);
    const atoms = kept.flat();
    const tree = materializeAtoms(run.wt, run.post.trunkSha, run.lastTree, atoms, run.setupKeep);
    const { source, excluded } = measureTrees(run.wt, run.post.loaded.config.paths, run.plan.line_count_mode, run.lastTree, tree);
    return { groups: kept, atoms, tree, source, excluded };
  };
  const full = evalPrefix(groups.length);
  if (full.source <= run.cap) return full;
  if (groups.length <= 1) {
    throw new PortError(
      'PORT_SLICE_OVERSIZED',
      'a single unit of ' + full.source + ' source lines exceeds cap ' + run.cap + ' (' + keyOf(full.atoms[0]!) + '); nothing may raise the cap',
    );
  }
  let lo = 1;
  let hi = groups.length - 1;
  let best: Prepared | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const probe = evalPrefix(mid);
    if (probe.source <= run.cap) {
      best = probe;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (!best) {
    const first = evalPrefix(1);
    throw new PortError(
      'PORT_SLICE_OVERSIZED',
      'a single unit of ' + first.source + ' source lines exceeds cap ' + run.cap + ' (' + keyOf(first.atoms[0]!) + '); nothing may raise the cap',
    );
  }
  // Ensure the worktree holds the winning prefix tree when the final binary-search probe overshot.
  if (best.groups.length !== lo - 1 || best.tree !== gitIn(run.wt, ['write-tree'])) {
    materializeAtoms(run.wt, run.post.trunkSha, run.lastTree, best.atoms, run.setupKeep);
  }
  return best;
}

function landSlice(run: EdgeRun, prep: Prepared, strict: boolean): void {
  const landed = new Set(prep.atoms);
  for (const a of prep.atoms) {
    if (a.kind === 'chunks') for (const id of a.chunks) a.file.hf!.landed.add(id);
  }
  run.pool = run.pool.filter((a) => !landed.has(a));
  for (const a of run.pool) {
    for (const need of [...a.needs.keys()]) if (landed.has(need)) a.needs.delete(need);
  }
  run.done.push({ atoms: prep.atoms, strict, tree: run.verify ? prep.tree : undefined, source: prep.source, excluded: prep.excluded });
  run.lastTree = prep.tree;
  run.seen.clear();
}

function sameAtoms(a: readonly Atom[][], b: readonly Atom[][]): boolean {
  const left = new Set(a.flat().flatMap(unitsOf));
  const right = new Set(b.flat().flatMap(unitsOf));
  return left.size === right.size && [...left].every((u) => right.has(u));
}

function tailSlices(run: EdgeRun): SliceWork[] {
  const out: SliceWork[] = [];
  for (const atom of [...run.pool].sort(poolOrder)) {
    const strict = atom.file.info.strict;
    const last = out[out.length - 1];
    if (last && last.strict === strict && last.source + atom.lines <= run.cap) {
      last.atoms.push(atom);
      last.source += atom.lines;
      last.excluded += atom.kind === 'chunks' ? 0 : atom.file.info.excluded;
    } else {
      out.push({ atoms: [atom], strict, source: atom.lines, excluded: atom.kind === 'chunks' ? 0 : atom.file.info.excluded });
    }
  }
  return out;
}

function snapshot(
  run: EdgeRun,
  oversizedGroups?: readonly Atom[][],
  oversizedEdges?: ReadonlyMap<Atom, ReadonlySet<Atom>>,
  oversizedExactPairs?: ReadonlySet<string>,
): PlanResult {
  const slices = buildSpecs(run.prior, [...run.done, ...tailSlices(run)], {
    cutMode: run.post.cutMode,
    mergeBase: run.post.mergeBase,
    trunkSha: run.post.trunkSha,
    lineMode: run.plan.line_count_mode,
    memberLabel: run.verify ? 'verify:edges' : 'edges',
  });
  rebindSliceParityFiles(slices, { ...run.post, trunkTree: run.trunkTree });
  const missingParitySlices = computeMissingParitySlices(slices, run.post.loaded, isCountedSourcePath);
  const firstUnverified = markReadiness(slices, run.cap);
  const verified = slices.filter((s) => s.verification === 'verified').length;
  const overCapWarn = overCapSlicesWarning(slices, run.cap);
  const warnings = overCapWarn ? [...(run.plan.warnings ?? []), overCapWarn] : (run.plan.warnings ?? []);
  const oversizedSccs =
    oversizedGroups && oversizedGroups.length > 0 ? toOversizedSccs(oversizedGroups, run.cap, oversizedEdges, oversizedExactPairs) : [];
  if (!run.verify) {
    return {
      ...run.plan,
      dep_order: 'full',
      slices,
      oversized_units: [],
      oversized_sccs: oversizedSccs,
      missing_parity_slices: missingParitySlices,
      plan_status: 'draft',
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }
  const summary: PlanVerifySummary = {
    ...run.summary,
    verified_slices: verified,
    total_slices: slices.length,
    first_unverified_slice: firstUnverified,
  };
  if (run.pool.length > 0) {
    summary.unrepaired = { items: run.pool.map(keyOf).slice(0, 200), diagnostics: run.lastDiagnostics };
  }
  const allVerified = firstUnverified === null && slices.length > 0 && run.pool.length === 0;
  return {
    ...run.plan,
    dep_order: 'full',
    slices,
    ...(allVerified ? { oversized_units: [], oversized_sccs: [] } : oversizedSccs.length > 0 ? { oversized_sccs: oversizedSccs } : {}),
    missing_parity_slices: missingParitySlices,
    plan_status: allVerified ? 'verified' : slices.length > 0 ? 'partial' : 'draft',
    verify: summary,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

function incompleteError(run: EdgeRun, why: string): PortError {
  const snap = snapshot(run);
  const v = snap.verify!;
  return new PortError(
    'PORT_SLICE_VERIFY_FAILED',
    why + '; verified up to slice ' + v.verified_slices + ' of ' + v.total_slices + ', first unverified slice ' + (v.first_unverified_slice ?? 'none'),
    { gateResult: snap },
  );
}

async function settleVerifiedSlice(run: EdgeRun): Promise<boolean> {
  const mkInc = (why: string) => incompleteError(run, why);
  let graph = buildExactGraph(run);
  let picked = packReady(run, graph);
  if (picked.groups.length === 0) return false;
  const allowed = new Set<unknown>(picked.groups.flat().flatMap(unitsOf));
  let fallback: Prepared | null = null;
  let rounds = 0;
  let bisects = 0;
  while (picked.groups.length > 0 && bisects <= MAX_BISECTS) {
    const prep = prepareSlice(run, picked.groups);
    const out = await runChecks(run, 'slice-' + String(sliceNo(run) + 1).padStart(2, '0'), prep, mkInc);
    if (out.ok) {
      landSlice(run, prep, picked.strict);
      return true;
    }
    rounds += 1;
    const learned = learnFromFailure(run, out, new Set(prep.atoms), graph.edges);
    for (const a of learned.wanted) for (const u of unitsOf(a)) allowed.add(u);
    let next: { groups: Atom[][]; strict: boolean } | null = null;
    if (learned.changed && rounds <= MAX_LEARN_ROUNDS) {
      graph = buildExactGraph(run);
      const openPack = rounds <= 2;
      next = packReady(run, graph, openPack ? undefined : { allowed, strict: picked.strict });
      if (openPack) for (const a of next.groups.flat()) for (const u of unitsOf(a)) allowed.add(u);
    }
    if (!next || sameAtoms(next.groups, prep.groups)) {
      const cut = await bisectSlice(run, prep.groups, out, prepareSlice, mkInc);
      bisects += 1;
      if (cut.passed && (!fallback || cut.passed.source > fallback.source)) fallback = cut.passed;
      for (const a of cut.culprit) for (const u of unitsOf(a)) allowed.delete(u);
      graph = buildExactGraph(run);
      next = packReady(run, graph, { allowed, strict: picked.strict });
      if (fallback && sameAtoms(next.groups, fallback.groups)) {
        landSlice(run, fallback, picked.strict);
        return true;
      }
    }
    if (next.groups.length === 0 && fallback) {
      landSlice(run, fallback, picked.strict);
      return true;
    }
    if (next.groups.length > 0) {
      picked = next;
    } else {
      graph = buildExactGraph(run);
      picked = packReady(run, graph);
      for (const a of picked.groups.flat()) for (const u of unitsOf(a)) allowed.add(u);
    }
  }
  if (fallback) {
    landSlice(run, fallback, picked.strict);
    return true;
  }
  return false;
}

function matchHint(atom: Atom, pattern: string): boolean {
  return atom.file.path === pattern || matchesAnyGlob(atom.file.path, [pattern]);
}

function applyMemberMapDepsToPool(run: EdgeRun): void {
  const map = run.post.loaded.memberMap;
  if (map.length === 0) return;
  const atomsByMember = new Map<string, Atom[]>();
  for (const atom of run.pool) {
    const m =
      matchMemberForFile(atom.file.path, map) ??
      (atom.file.entry.oldPath && atom.file.entry.status.startsWith('R')
        ? matchMemberForFile(atom.file.entry.oldPath, map)
        : null);
    if (!m) continue;
    const list = atomsByMember.get(m.id);
    if (list) list.push(atom);
    else atomsByMember.set(m.id, [atom]);
  }
  for (const m of map) {
    const deps = m.depends_on ?? [];
    if (deps.length === 0) continue;
    const consumers = atomsByMember.get(m.id);
    if (!consumers || consumers.length === 0) continue;
    for (const depId of deps) {
      if (depId === m.id) continue;
      const providers = atomsByMember.get(depId);
      if (!providers || providers.length === 0) continue;
      for (const c of consumers) {
        for (const p of providers) if (c !== p) c.needs.set(p, 'hint:member_depends_on');
      }
    }
  }
}

function buildScopedTargetTree(
  wt: string,
  baseTree: string,
  trunkSha: string,
  allEntries: readonly import('./types').GitDiffEntry[],
  scopedEntries: readonly import('./types').GitDiffEntry[],
): string {
  if (scopedEntries.length === allEntries.length) return gitIn(wt, ['rev-parse', trunkSha + '^{tree}']);
  gitIn(wt, ['read-tree', '--reset', '-u', baseTree]);
  const deleted = scopedEntries.flatMap((e) =>
    e.status === 'D' ? [e.path] : e.status.startsWith('R') && e.oldPath && e.oldPath !== e.path ? [e.oldPath] : [],
  );
  const present = scopedEntries.filter((e) => e.status !== 'D').map((e) => e.path);
  for (let i = 0; i < deleted.length; i += 200) {
    gitIn(wt, ['--literal-pathspecs', 'rm', '-q', '-f', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], encodeGitPathspecsZ(deleted.slice(i, i + 200)));
  }
  for (let i = 0; i < present.length; i += 200) {
    gitIn(wt, ['--literal-pathspecs', 'checkout', trunkSha, '--pathspec-from-file=-', '--pathspec-file-nul'], encodeGitPathspecsZ(present.slice(i, i + 200)));
  }
  const tree = gitIn(wt, ['write-tree']);
  gitIn(wt, ['read-tree', '--reset', '-u', baseTree]);
  return tree;
}

function applyPlanHintsToPool(run: EdgeRun): string[] {
  const hints = run.post.loaded.config.plan_hints;
  const notes: string[] = [];
  (hints?.co_land ?? []).forEach((patterns, groupId) => {
    const members = run.pool.filter((a) => patterns.some((p) => matchHint(a, p)));
    if (members.length < 2) return;
    if (linesOf(members) > run.cap) {
      throw new PortError(
        'PORT_SLICE_OVERSIZED',
        'plan_hints.co_land group ' + groupId + ' needs ' + linesOf(members) + ' source lines in one slice, over cap ' + run.cap + '; hints never raise the cap, so split the group',
      );
    }
    if (members.some((a) => a.file.info.strict !== members[0]!.file.info.strict)) {
      throw new PortError('PORT_SLICE_STRICT_MIXED', 'plan_hints.co_land group ' + groupId + ' mixes strict and non-strict paths');
    }
    members.forEach((a, i) => a.needs.set(members[(i + 1) % members.length]!, 'hint:co_land'));
    notes.push('co_land: ' + members.length + ' item(s) of group ' + groupId + ' land in one slice');
  });
  for (const rule of hints?.land_after ?? []) {
    const anchors = run.pool.filter((a) => matchHint(a, rule.after));
    const movers = run.pool.filter((a) => matchHint(a, rule.path) && !anchors.includes(a));
    if (anchors.length === 0 || movers.length === 0) continue;
    for (const m of movers) for (const anchor of anchors) m.needs.set(anchor, 'hint:land_after');
    notes.push('land_after: ' + movers.length + ' item(s) matching ' + rule.path + ' land with or after ' + rule.after);
  }
  return notes;
}

function throwIfOversizedScc(run: EdgeRun, graph: Graph, logVerify: boolean): void {
  const stuck = graph.groups.filter((g) => linesOf(g) > run.cap).sort((x, y) => linesOf(y) - linesOf(x));
  if (stuck.length === 0) return;
  const largestFiles = new Set(stuck[0]!.map((a) => a.file.path)).size;
  if (logVerify) {
    run.opts.log?.(
      'verify: ' + stuck.length + ' irreducible exact-edge SCC(s) exceed cap ' + run.cap + '; largest is ' + linesOf(stuck[0]!) + ' lines across ' + largestFiles + ' file(s): ' + stuck[0]!.slice(0, 6).map(keyOf).join(', '),
    );
  }
  throw new PortError(
    'PORT_SLICE_SCC_OVERSIZED',
    stuck.length + ' dependency cycle(s) exceed cap ' + run.cap + ' source lines (largest ' + linesOf(stuck[0]!) + ' lines across ' + largestFiles + ' file(s))',
    { gateResult: snapshot(run, stuck, graph.edges, graph.exactPairs) },
  );
}

async function executeDraftOrVerifyLoop(run: EdgeRun): Promise<void> {
  if (!run.verify) {
    while (run.pool.length > 0) {
      const graph = buildExactGraph(run);
      throwIfOversizedScc(run, graph, false);
      const picked = packReady(run, graph);
      if (picked.groups.length === 0) break;
      landSlice(run, prepareSlice(run, picked.groups), picked.strict);
    }
    return;
  }
  while (run.pool.length > 0) {
    throwIfOversizedScc(run, buildExactGraph(run), true);
    const prevTree = run.lastTree;
    const prevWaiting = run.pool.filter((a) => a.blockedUntil > sliceNo(run)).length;
    if (await settleVerifiedSlice(run)) {
      if (run.pool.length > 0) {
        throwIfOversizedScc(run, buildExactGraph(run), true);
        const snap = snapshot(run);
        const latest = snap.slices[run.prior.length + run.done.length - 1];
        if (latest) replayVerified(run.wt, run.post.trunkSha, prevTree, [latest]);
        run.opts.onProgress?.(snap);
      }
      continue;
    }
    const waiting = run.pool.filter((a) => a.blockedUntil > sliceNo(run));
    if (waiting.length > prevWaiting && packReady(run, buildExactGraph(run)).groups.length > 0) continue;
    if (waiting.length === 0 || run.lastChanceTree === run.lastTree) {
      throwIfOversizedScc(run, buildExactGraph(run), true);
      return;
    }
    run.lastChanceTree = run.lastTree;
    for (const a of waiting) a.blockedUntil = 0;
  }
}

/**
 * Plans (and when `opts.verify` is true, verifies) cumulative slices bottom-up using exact edges
 * from `commands.edges_cmd` (or `--edges-cmd`). Never loosens or bypasses `cap_source_lines`.
 */
export async function planWithEdgesCmd(
  plan: PlanResult,
  post: PlanPostContext,
  opts: VerifyPlanOpts,
  edgesSpec: CommandSpec,
  specFromCli = false,
): Promise<PlanResult> {
  const commands = post.loaded.config.commands;
  if (opts.verify && !commands?.verify_cmd) {
    throw new PortError('PORT_CONFIG_INVALID', 'plan --verify needs commands.verify_cmd in .gstack/port.json');
  }
  const edgesProvenance = specFromCli || post.loaded.trust !== 'base' ? 'candidate' : 'base';
  assertRepoCommandsAllowed('commands.edges_cmd', edgesSpec, opts.allowRepoCommands, edgesProvenance);
  if (opts.verify && commands?.verify_cmd) {
    assertRepoCommandsAllowed('commands.verify_cmd', commands.verify_cmd, opts.allowRepoCommands, post.loaded.trust === 'base' ? 'base' : 'candidate');
  }
  assertSafeCandidateCiEvent();
  const verifyWarnings = opts.verify ? checkVerifyCommandWarnings(commands) : [];
  for (const sw of verifyWarnings) {
    const line = formatStructuredWarning(sw);
    if (!post.loaded.warnings.includes(line)) post.loaded.warnings.push(line);
    if (!post.loaded.structuredWarnings) post.loaded.structuredWarnings = [];
    if (!post.loaded.structuredWarnings.some((x) => x.code === sw.code && x.message === sw.message)) {
      post.loaded.structuredWarnings.push(sw);
    }
  }
  const wtParent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-port-edges-plan-wt-')));
  const handle = createPrivateWorktree(post.repoRoot, wtParent, post.mergeBase, 'plan-edges');
  const unhook = registerCleanupHook(handle.cleanup);
  const wt = handle.worktreeDir;
  let run: EdgeRun | undefined;
  let result: PlanResult;
  try {
    const baseTree = gitIn(wt, ['rev-parse', post.mergeBase + '^{tree}']);
    const scopedAll = filterMigrationEntries(wt, post.diffEntries, post.loaded, plan.line_count_mode);
    const scopedTargetTree = buildScopedTargetTree(wt, baseTree, post.trunkSha, post.diffEntries, scopedAll);
    const replayed = opts.verify
      ? replayVerified(wt, post.trunkSha, baseTree, plan.slices, {
          paths: post.loaded.config.paths,
          lineMode: plan.line_count_mode,
          cap: plan.cap_source_lines,
        })
      : { tree: baseTree, count: 0 };
    const prior = plan.slices.slice(0, replayed.count);
    const lastTree = replayed.tree;
    const entries = prior.length > 0 ? diffNumstatAndRaw(wt, lastTree, scopedTargetTree, { minimal: true }) : scopedAll;
    const trunkTree = post.trunkTree ?? listTreeEntries(post.repoRoot, post.trunkSha);
    const rank = new Map<string, number>();
    plan.slices.forEach((s, i) => {
      [...s.files, ...s.deleted_files, ...(s.file_parts ?? []).map((p) => p.path)].forEach((p) => {
        if (!rank.has(p)) rank.set(p, i);
      });
    });
    const files = loadAtomFiles(
      wt,
      entries,
      (e) => entryInfo(wt, e, post.loaded, plan.line_count_mode),
      (p) => rank.get(p) ?? plan.slices.length,
      plan.line_count_mode,
    );
    const activeRun: EdgeRun = {
      post, opts, plan, wt, cap: plan.cap_source_lines, verify: opts.verify, trunkTree, rawEdges: [],
      byPath: new Map(files.map((f) => [f.path, f])),
      pool: initialAtoms(files, plan.cap_source_lines),
      done: [], prior, lastTree,
      summary: {
        runs: 0, verified_slices: prior.length, total_slices: plan.slices.length, first_unverified_slice: null,
        smoke: Boolean(commands?.smoke_cmd), scope: commands?.verify_scope ?? 'all',
        config_sha: computeVerifyConfigSha(post.loaded, plan.line_count_mode, edgesSpec),
        repairs: [], hint_notes: [],
        ...(verifyWarnings.length > 0 ? { warnings: verifyWarnings } : {}),
      },
      setupSig: null, setupKeep: new Set(), lastDiagnostics: '', lastChanceTree: '', seen: new Set(),
      verifiedBreaks: new Set(), ignoredOneWayEdges: new Set(),
    };
    run = activeRun;
    applyMemberMapDepsToPool(activeRun);
    activeRun.summary.hint_notes = applyPlanHintsToPool(activeRun);
    addContractImplementationOrder(activeRun.pool);
    if (opts.verify) {
      if (prior.length === 0) {
        gitIn(wt, ['read-tree', '--reset', '-u', baseTree]);
        const base = await runChecks(activeRun, 'merge-base', { atoms: [], source: 0, tree: baseTree }, (why) => incompleteError(activeRun, why));
        if (!base.ok) {
          throw new PortError('PORT_ADAPTER_FAILED', 'commands.' + base.stage + '_cmd already fails on the merge base before any slice lands, so no slice can be judged: ' + activeRun.lastDiagnostics);
        }
      } else {
        opts.log?.('verify: resumed ' + prior.length + ' already verified slice(s)');
        gitIn(wt, ['read-tree', '--reset', '-u', lastTree]);
        if (activeRun.pool.length > 0) await ensureSetup(activeRun, 'resume-base', []);
      }
    }
    if (activeRun.pool.length > 0) {
      const edgeRes = await runEdgesCmd({
        repoRoot: post.repoRoot, loaded: post.loaded, spec: edgesSpec, specFromCli,
        mergeBase: post.mergeBase, trunkSha: post.trunkSha, fromTree: lastTree, diffEntries: entries,
        baseWorktreeDir: opts.verify ? wt : undefined, allowRepoCommands: opts.allowRepoCommands,
        maxOutputBytes: opts.maxOutputBytes, log: opts.log,
      });
      activeRun.rawEdges = edgeRes.edges;
      gitIn(wt, ['read-tree', '--reset', '-u', lastTree]);
      cleanUntrackedPreserving(wt, activeRun.setupKeep);
    }
    await executeDraftOrVerifyLoop(activeRun);
    result = snapshot(activeRun);
    if (opts.verify) {
      const verifiedReplay = replayVerified(wt, post.trunkSha, baseTree, result.slices);
      if (activeRun.pool.length === 0 && verifiedReplay.tree !== scopedTargetTree) {
        throw new PortError('PORT_ADAPTER_FAILED', 'the verified slices together do not reproduce the target migration tree; this is a planner fault, not a property of the diff');
      }
    }
  } finally {
    unhook();
    handle.cleanup();
    fs.rmSync(wtParent, { recursive: true, force: true });
  }
  if (opts.verify && run && (run.pool.length > 0 || result.verify?.first_unverified_slice)) {
    throw incompleteError(run, run.pool.length + ' item(s) pass verification in no order under cap ' + run.cap + ': ' + run.pool.slice(0, 8).map(keyOf).join(', '));
  }
  return result;
}
