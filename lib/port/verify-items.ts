import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AdapterRunResult } from './exec';
import { buildCutRecipe } from './plan-scc';
import { listTreeEntries, matchesAnyGlob } from './git';
import { associateTestsToTargets, type TestAttachmentTarget } from './test-attach';
import {
  PortError,
  type CommandSpec,
  type GitDiffEntry,
  type LineCountMode,
  type LoadedPortConfig,
  type PlanResult,
  type PortPathsConfig,
  type PortPlanHints,
  type SliceFilePart,
  type SliceSpec,
  type TreeEntry,
} from './types';
import { verifyCmdRequiresFullExit } from './verify-cmd-check';
import { synthFilePart, type HunkFile } from './verify-hunks';

export interface VerifyItem {
  key: string;
  path: string;
  kind: 'file' | 'delete' | 'part' | 'hunk';
  part?: SliceFilePart;
  hunk?: { file: HunkFile; id: number };
  /** old path of a rename; it is removed in the same slice the new path lands in, so both halves always move as one item. */
  renamedFrom?: string;
  lines: number;
  excluded: number;
  strict: boolean;
  strictReasons: string[];
  group?: number;
  deferrals: number;
}

export interface WorkSlice {
  origin: SliceSpec | null;
  strict: boolean;
  items: VerifyItem[];
  tree?: string;
}

export interface PathLineInfo {
  counted: boolean;
  lines: number;
  excluded: number;
  strict: boolean;
  strictReasons: string[];
  renamedFrom?: string;
  /** what the new path counts when its old path is removed in another slice: a whole new file, as check-slice sees it. */
  apart?: { lines: number; excluded: number };
}

const NO_INFO: PathLineInfo = { counted: false, lines: 0, excluded: 0, strict: false, strictReasons: [] };

export function buildWorkSlices(plan: PlanResult, info: ReadonlyMap<string, PathLineInfo>): WorkSlice[] {
  return plan.slices.map((spec) => {
    const items: VerifyItem[] = [];
    const paired = new Set<string>();
    for (const file of spec.files) {
      const li = info.get(file) ?? NO_INFO;
      const renamedFrom = li.renamedFrom !== undefined && spec.deleted_files.includes(li.renamedFrom) ? li.renamedFrom : undefined;
      if (renamedFrom !== undefined) paired.add(renamedFrom);
      const count = renamedFrom === undefined && li.apart ? li.apart : li;
      items.push({ key: file, path: file, kind: 'file', lines: count.lines, excluded: count.excluded, strict: li.strict, strictReasons: li.strictReasons, deferrals: 0, ...(renamedFrom !== undefined ? { renamedFrom } : {}) });
    }
    for (const file of spec.deleted_files) {
      if (paired.has(file)) continue;
      const li = info.get(file) ?? NO_INFO;
      items.push({ key: 'delete:' + file, path: file, kind: 'delete', lines: li.lines, excluded: li.excluded, strict: li.strict, strictReasons: li.strictReasons, deferrals: 0 });
    }
    const parts = [...(spec.file_parts ?? [])].sort((a, b) => a.path.localeCompare(b.path) || a.part_index - b.part_index);
    for (const part of parts) {
      const li = info.get(part.path) ?? { ...NO_INFO, counted: true };
      const counted = li.counted;
      items.push({
        key: part.part_id, path: part.path, kind: 'part', part, lines: counted ? part.lines : 0, excluded: counted ? 0 : part.lines,
        strict: li.strict, strictReasons: li.strictReasons, deferrals: 0,
      });
    }
    return { origin: spec, strict: spec.strict, items, ...(spec.verification === 'verified' && spec.verified_tree ? { tree: spec.verified_tree } : {}) };
  });
}

export function sliceLines(items: readonly VerifyItem[]): number {
  return items.reduce((sum, it) => sum + it.lines, 0);
}

/** Everything that must move together with the seeds inside one slice: later parts of the same file and co-land groupmates. */
export function bundleOf(slice: WorkSlice, seeds: readonly VerifyItem[]): VerifyItem[] {
  const out = new Set<VerifyItem>(seeds);
  let grew = true;
  while (grew) {
    grew = false;
    for (const it of slice.items) {
      if (out.has(it)) continue;
      for (const s of out) {
        const laterPart = it.kind === 'part' && s.kind === 'part' && it.path === s.path && it.part!.part_index > s.part!.part_index;
        if (laterPart || (it.group !== undefined && it.group === s.group)) {
          out.add(it);
          grew = true;
          break;
        }
      }
    }
  }
  return slice.items.filter((it) => out.has(it));
}

function findSlice(slices: readonly WorkSlice[], item: VerifyItem): number {
  return slices.findIndex((s) => s.items.includes(item));
}

/** Sorts file-part items for the same file into ascending part_index order in place, preserving all other items' relative order. */
export function canonicalizeSliceItemParts(items: VerifyItem[]): void {
  const slotsByPath = new Map<string, number[]>();
  items.forEach((it, idx) => {
    if (it.kind !== 'part') return;
    const slots = slotsByPath.get(it.path);
    if (slots) slots.push(idx);
    else slotsByPath.set(it.path, [idx]);
  });
  for (const slots of slotsByPath.values()) {
    if (slots.length < 2) continue;
    const sorted = slots.map((idx) => items[idx]!).sort((a, b) => a.part!.part_index - b.part!.part_index);
    slots.forEach((slotIdx, k) => {
      items[slotIdx] = sorted[k]!;
    });
  }
}

/** Inserts items at the front of the slice at `index`, or of a new slice there when strictness differs or none exists. */
export function placeAtFront(slices: WorkSlice[], index: number, items: readonly VerifyItem[]): void {
  if (items.length === 0) return;
  const strict = items.some((it) => it.strict);
  const target = slices[index];
  if (target && target.strict === strict && !target.tree) {
    target.items.unshift(...items);
    canonicalizeSliceItemParts(target.items);
    return;
  }
  const nextItems = [...items];
  canonicalizeSliceItemParts(nextItems);
  slices.splice(Math.min(index, slices.length), 0, { origin: null, strict, items: nextItems });
}

/** Keeps file parts in order: a part moved to `toIndex` drags along its later parts that sat in earlier slices. */
export function dragLaterParts(slices: WorkSlice[], moved: readonly VerifyItem[], fromIndex: number, toIndex: number): VerifyItem[] {
  const dragged: VerifyItem[] = [];
  const seeds: VerifyItem[] = [...moved];
  for (let i = fromIndex; i < Math.min(toIndex, slices.length); i += 1) {
    const slice = slices[i]!;
    const rawHit = slice.items.filter(
      (it) =>
        it.kind === 'part' &&
        !seeds.includes(it) &&
        seeds.some((m) => m.kind === 'part' && m.path === it.path && m.part!.part_index < it.part!.part_index),
    );
    if (rawHit.length === 0) continue;
    const hit = bundleOf(slice, rawHit);
    slice.items = slice.items.filter((it) => !hit.includes(it));
    dragged.push(...hit);
    seeds.push(...hit);
  }
  return dragged;
}

/** Moves trailing items of any slice over the cap into the next slice. The cap itself never moves. */
export function spillOverflow(slices: WorkSlice[], from: number, cap: number): void {
  for (let i = Math.max(0, from); i < slices.length; i += 1) {
    const slice = slices[i]!;
    if (slice.tree) continue;
    canonicalizeSliceItemParts(slice.items);
    let cut = slice.items.length;
    let total = sliceLines(slice.items);
    while (total > cap && cut > 1) {
      cut -= 1;
      total -= slice.items[cut]!.lines;
    }
    if (total > cap) {
      throw new PortError('PORT_SLICE_OVERSIZED', 'a single unit of ' + total + ' source lines exceeds cap ' + cap + ' (' + slice.items[0]!.key + '); no repair or hint may raise the cap');
    }
    if (cut === slice.items.length) continue;
    const grouped = bundleOf(slice, slice.items.slice(cut));
    let tail = slice.items.filter((it) => grouped.includes(it));
    if (tail.length === slice.items.length) {
      const keep = new Set<VerifyItem>([slice.items[0]!]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const it of slice.items) {
          if (keep.has(it)) continue;
          for (const k of keep) {
            const sameGroup = it.group !== undefined && it.group === k.group;
            const earlierPart = it.kind === 'part' && k.kind === 'part' && it.path === k.path && it.part!.part_index < k.part!.part_index;
            if (sameGroup || earlierPart) {
              keep.add(it);
              grew = true;
              break;
            }
          }
        }
      }
      const keepList = slice.items.filter((it) => keep.has(it));
      const keepLines = sliceLines(keepList);
      if (keepLines > cap) {
        throw new PortError('PORT_SLICE_OVERSIZED', 'co_land bundle of ' + keepLines + ' source lines exceeds cap ' + cap + ' (' + keepList[0]!.key + '); no repair or hint may raise the cap');
      }
      tail = slice.items.filter((it) => !keep.has(it));
    }
    slice.items = slice.items.filter((it) => !tail.includes(it));
    placeAtFront(slices, i + 1, tail);
  }
}

function matchHint(item: VerifyItem, pattern: string): boolean {
  return item.path === pattern || matchesAnyGlob(item.path, [pattern]);
}

/** Applies co-land and ordering hints. A hint can move work between slices; it can never raise the cap. */
export function applyPlanHints(slices: WorkSlice[], hints: PortPlanHints | undefined, cap: number): string[] {
  const notes: string[] = [];
  if (!hints) return notes;
  const mergedGroups: VerifyItem[][] = [];
  for (const patterns of hints.co_land ?? []) {
    const members = [...new Set(slices.flatMap((s) => s.items.filter((it) => patterns.some((p) => matchHint(it, p)))))];
    if (members.length < 2) continue;
    const combined = new Set<VerifyItem>(members);
    for (let k = mergedGroups.length - 1; k >= 0; k -= 1) {
      if (members.some((it) => mergedGroups[k]!.includes(it))) {
        for (const it of mergedGroups[k]!) combined.add(it);
        mergedGroups.splice(k, 1);
      }
    }
    mergedGroups.push([...combined]);
  }
  mergedGroups.forEach((members, groupId) => {
    const total = sliceLines(members);
    if (total > cap) {
      throw new PortError('PORT_SLICE_OVERSIZED', 'plan_hints.co_land group ' + groupId + ' needs ' + total + ' source lines in one slice, over cap ' + cap + '; hints never raise the cap, so split the group');
    }
    for (const it of members) it.group = groupId;
    const last = Math.max(...members.map((it) => findSlice(slices, it)));
    const strict = slices[last]!.strict;
    if (members.some((it) => it.strict !== strict)) {
      throw new PortError('PORT_SLICE_STRICT_MIXED', 'plan_hints.co_land group ' + groupId + ' mixes strict and non-strict paths');
    }
    const collected: VerifyItem[] = [];
    for (let i = 0; i < last; i += 1) {
      const moving = slices[i]!.items.filter((it) => members.includes(it));
      if (moving.length === 0) continue;
      slices[i]!.items = slices[i]!.items.filter((it) => !moving.includes(it));
      collected.push(...moving);
    }
    if (collected.length > 0) {
      slices[last]!.items.unshift(...collected);
      canonicalizeSliceItemParts(slices[last]!.items);
      notes.push('co_land group ' + groupId + ': moved ' + collected.length + ' item(s) into ' + (slices[last]!.origin?.id ?? 'slice ' + (last + 1)));
    }
  });
  const rules = hints.land_after ?? [];
  for (let pass = 0; pass <= rules.length + 1; pass += 1) {
    let movedAny = false;
    for (const rule of rules) {
      const anchors = slices.map((s, i) => (s.items.some((it) => matchHint(it, rule.after)) ? i : -1)).filter((i) => i >= 0);
      if (anchors.length === 0) continue;
      const anchor = Math.max(...anchors);
      for (let i = 0; i < anchor; i += 1) {
        const moving = bundleOf(slices[i]!, slices[i]!.items.filter((it) => matchHint(it, rule.path) && !matchHint(it, rule.after)));
        if (moving.length === 0) continue;
        slices[i]!.items = slices[i]!.items.filter((it) => !moving.includes(it));
        const target = slices[anchor]!;
        const mergeIntoTarget = target.strict === moving.some((it) => it.strict) && !target.tree;
        const insertAt = mergeIntoTarget ? anchor : anchor + 1;
        const dragged = dragLaterParts(slices, moving, i + 1, insertAt);
        if (mergeIntoTarget) {
          target.items.push(...moving, ...dragged);
          canonicalizeSliceItemParts(target.items);
        } else {
          placeAtFront(slices, insertAt, [...moving, ...dragged]);
        }
        movedAny = true;
        notes.push('land_after: moved ' + moving.length + ' item(s) matching ' + rule.path + ' to land with or after ' + rule.after);
      }
    }
    spillOverflow(slices, 0, cap);
    if (!movedAny) break;
    if (pass === rules.length + 1) {
      throw new PortError('PORT_CONFIG_INVALID', 'plan_hints.land_after rules form a cycle or cannot all be satisfied under cap ' + cap);
    }
  }
  return notes;
}

/** File parts for the regions each slice lands, built in slice order so every part applies on the one before it. */
function synthHunkParts(live: readonly WorkSlice[], lineMode: LineCountMode): Array<{ parts: SliceFilePart[]; hunkLines: number }> {
  const state = new Map<HunkFile, Set<number>>();
  const perSlice = live.map((s) => {
    const byFile = new Map<HunkFile, number[]>();
    for (const it of s.items) if (it.kind === 'hunk') byFile.set(it.hunk!.file, [...(byFile.get(it.hunk!.file) ?? []), it.hunk!.id]);
    return [...byFile]
      .sort(([a], [b]) => a.path.localeCompare(b.path))
      .map(([hf, ids]) => {
        const prev = state.get(hf) ?? new Set<number>();
        const next = new Set([...prev, ...ids]);
        state.set(hf, next);
        return synthFilePart(hf, prev, next, lineMode);
      });
  });
  const synthPaths = new Set(perSlice.flat().map((p) => p.path));
  const all = live.map((s, i) => [
    ...s.items
      .filter((it) => it.kind === 'part')
      .sort((a, b) => a.path.localeCompare(b.path) || a.part!.part_index - b.part!.part_index)
      .map((it) => (synthPaths.has(it.path) ? { ...it.part! } : it.part!)),
    ...perSlice[i]!,
  ]);
  for (const filePath of synthPaths) {
    const chain = all.flat().filter((p) => p.path === filePath);
    chain.forEach((p, k) => {
      p.part_index = k + 1;
      p.total_parts = chain.length;
      p.part_id = filePath + (k === chain.length - 1 ? '#part-final' : '#part-' + String(k + 1));
    });
  }
  return all.map((parts, i) => ({
    parts: [...parts].sort((a, b) => a.path.localeCompare(b.path) || a.part_index - b.part_index),
    hunkLines: perSlice[i]!.reduce((sum, p) => sum + p.lines, 0),
  }));
}

function atomicBundles(items: readonly VerifyItem[]): VerifyItem[][] {
  const ordered = [...items];
  canonicalizeSliceItemParts(ordered);
  const bundles: VerifyItem[][] = [];
  const byGroup = new Map<number, VerifyItem[]>();
  for (const it of ordered) {
    if (it.group !== undefined) {
      let g = byGroup.get(it.group);
      if (!g) {
        g = [];
        byGroup.set(it.group, g);
        bundles.push(g);
      }
      g.push(it);
    } else {
      bundles.push([it]);
    }
  }
  for (const b of bundles) canonicalizeSliceItemParts(b);
  return bundles;
}

function measureWithHunks(
  items: readonly VerifyItem[],
  hunkState: ReadonlyMap<HunkFile, ReadonlySet<number>>,
  lineMode: LineCountMode,
): number {
  const byFile = new Map<HunkFile, number[]>();
  let total = 0;
  for (const it of items) {
    if (it.kind === 'hunk') {
      const list = byFile.get(it.hunk!.file);
      if (list) list.push(it.hunk!.id);
      else byFile.set(it.hunk!.file, [it.hunk!.id]);
    } else {
      total += it.lines;
    }
  }
  for (const [hf, ids] of byFile) {
    const prev = hunkState.get(hf) ?? new Set<number>();
    const next = new Set<number>([...prev, ...ids]);
    total += synthFilePart(hf, prev, next, lineMode).lines;
  }
  return total;
}

function advanceHunkState(items: readonly VerifyItem[], hunkState: Map<HunkFile, Set<number>>): void {
  for (const it of items) {
    if (it.kind !== 'hunk') continue;
    let set = hunkState.get(it.hunk!.file);
    if (!set) {
      set = new Set<number>();
      hunkState.set(it.hunk!.file, set);
    }
    set.add(it.hunk!.id);
  }
}

function packBundlesIntoSlices(
  items: readonly VerifyItem[],
  cap: number,
  measure: (cand: readonly VerifyItem[]) => number,
  onFlush: (flushed: readonly VerifyItem[]) => void,
  firstOrigin: SliceSpec | null,
): WorkSlice[] {
  const out: WorkSlice[] = [];
  let cur: VerifyItem[] = [];
  let curStrict: boolean | null = null;
  const flush = (): void => {
    if (cur.length === 0) return;
    canonicalizeSliceItemParts(cur);
    out.push({ origin: out.length === 0 ? firstOrigin : null, strict: Boolean(curStrict), items: cur });
    onFlush(cur);
    cur = [];
    curStrict = null;
  };
  for (const bundle of atomicBundles(items)) {
    const bStrict = bundle.some((it) => it.strict);
    if (cur.length > 0) {
      const cand = [...cur, ...bundle];
      if (curStrict === bStrict && measure(cand) <= cap) {
        cur = cand;
      } else {
        flush();
        cur = [...bundle];
        curStrict = bStrict;
      }
    } else {
      cur = [...bundle];
      curStrict = bStrict;
    }
  }
  flush();
  return out;
}

/** Packs deferred/parked items into bounded slices respecting cap, strictness isolation, co_land bundles, and file_parts order. */
export function packItemsBounded(items: readonly VerifyItem[], cap: number): WorkSlice[] {
  if (items.length === 0) return [];
  return packBundlesIntoSlices(items, cap, sliceLines, () => {}, null);
}

/** Clones and re-packs unverified slices plus parked/unrepaired tail items so saved snapshots stay strictly within cap without mutating live work. */
export function packWorkForSnapshot(
  work: readonly WorkSlice[],
  tailItems: readonly VerifyItem[],
  cap: number,
  lineMode: LineCountMode,
): WorkSlice[] {
  const live = work.filter((s) => s.items.length > 0);
  const firstUnverified = live.findIndex((s) => !s.tree);
  const verified = firstUnverified === -1 ? live : live.slice(0, firstUnverified);
  const unverified = firstUnverified === -1 ? [] : live.slice(firstUnverified);
  const hunkState = new Map<HunkFile, Set<number>>();
  for (const s of verified) advanceHunkState(s.items, hunkState);
  const out: WorkSlice[] = [...verified];
  const measure = (cand: readonly VerifyItem[]) => measureWithHunks(cand, hunkState, lineMode);
  const advance = (flushed: readonly VerifyItem[]) => advanceHunkState(flushed, hunkState);
  for (const s of unverified) {
    const cloned = [...s.items];
    canonicalizeSliceItemParts(cloned);
    const strict = cloned[0]!.strict;
    const uniformStrict = cloned.every((it) => it.strict === strict);
    if (uniformStrict && measure(cloned) <= cap) {
      out.push({ origin: s.origin, strict, items: cloned });
      advance(cloned);
    } else {
      out.push(...packBundlesIntoSlices(cloned, cap, measure, advance, s.origin));
    }
  }
  if (tailItems.length > 0) {
    out.push(...packBundlesIntoSlices(tailItems, cap, measure, advance, null));
  }
  return out;
}

export function rebuildPlanSlices(
  slices: readonly WorkSlice[],
  ctx: { cutMode: SliceSpec['cut_mode']; mergeBase: string; trunkSha: string; lineMode: LineCountMode },
): SliceSpec[] {
  const live = slices.filter((s) => s.items.length > 0);
  const idOf = (i: number) => 'slice-' + String(i + 1).padStart(2, '0');
  const renamed = new Map<string, { id: string; index: number }>();
  live.forEach((s, i) => {
    if (s.origin && !renamed.has(s.origin.id)) renamed.set(s.origin.id, { id: idOf(i), index: i });
  });
  const allParts = synthHunkParts(live, ctx.lineMode);
  return live.map((s, i) => {
    const files = s.items.filter((it) => it.kind === 'file').map((it) => it.path).sort();
    const deleted = s.items.flatMap((it) => (it.kind === 'delete' ? [it.path] : it.renamedFrom !== undefined ? [it.renamedFrom] : [])).sort();
    const { parts, hunkLines } = allParts[i]!;
    const strictItems = s.items.filter((it) => it.strict);
    const depByIndex = new Map<number, string>();
    for (const rawDep of s.origin?.depends_on_slices ?? []) {
      const target = renamed.get(rawDep);
      if (target && target.index < i) depByIndex.set(target.index, target.id);
    }
    const deps = [...depByIndex.entries()].sort(([a], [b]) => a - b).map(([, id]) => id);
    return {
      index: i + 1,
      id: idOf(i),
      members: s.origin?.members ?? ['repair:moved'],
      files,
      ...(parts.length > 0 ? { file_parts: parts } : {}),
      deleted_files: deleted,
      source_lines: sliceLines(s.items.filter((it) => it.kind !== 'hunk')) + hunkLines,
      excluded_lines: s.items.reduce((sum, it) => sum + it.excluded, 0),
      strict: strictItems.length > 0,
      strict_reasons: [...new Set(strictItems.flatMap((it) => it.strictReasons))].sort(),
      depends_on_slices: deps,
      parity_files: s.origin?.parity_files ?? [],
      cut_mode: ctx.cutMode,
      cut_commands: buildCutRecipe(ctx.cutMode, ctx.mergeBase, ctx.trunkSha, files, deleted, parts),
      verification: s.tree ? 'verified' as const : 'unverified' as const,
      ...(s.tree ? { verified_tree: s.tree } : {}),
    };
  });
}

export function markReadiness(slices: SliceSpec[], cap?: number): string | null {
  const first = slices.findIndex(
    (s) => s.verification !== 'verified' || (cap !== undefined && s.source_lines > cap),
  );
  slices.forEach((s, i) => {
    s.ready_to_cut = first === -1 || i < first;
    if (!s.ready_to_cut) {
      s.verification = 'unverified';
      delete s.verified_tree;
    }
  });
  return first === -1 ? null : slices[first]!.id;
}

export function hasEarlierUnpulledPart(
  work: readonly WorkSlice[],
  fromIndex: number,
  group: readonly VerifyItem[],
  alreadyPulled: readonly VerifyItem[],
): boolean {
  for (const g of group) {
    if (g.kind !== 'part') continue;
    for (let j = fromIndex; j < work.length; j += 1) {
      for (const other of work[j]!.items) {
        if (
          other.kind === 'part' &&
          other.path === g.path &&
          other.part!.part_index < g.part!.part_index &&
          !group.includes(other) &&
          !alreadyPulled.includes(other)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

export function overCapSlicesWarning(slices: readonly SliceSpec[], cap: number): string | null {
  const overCap = slices.filter((s) => s.source_lines > cap);
  if (overCap.length === 0) return null;
  return (
    overCap.length +
    ' unverified slice(s) exceed cap ' +
    cap +
    ': ' +
    overCap.map((s) => s.id + ' (' + s.source_lines + ' > ' + cap + ')').join(', ') +
    '; split oversized units before cutting'
  );
}

function sliceIndexFromId(id: string): number {
  const m = /^slice-(\d+)$/.exec(id);
  return m ? Number.parseInt(m[1]!, 10) : Number.MAX_SAFE_INTEGER;
}

export function rebindSliceParityFiles(
  slices: SliceSpec[],
  ctx: {
    repoRoot: string;
    loaded: LoadedPortConfig;
    trunkSha: string;
    diffEntries: readonly GitDiffEntry[];
    trunkTree?: ReadonlyMap<string, TreeEntry>;
  },
): void {
  const { repoRoot, loaded, trunkSha, diffEntries } = ctx;
  const ciGlobs = loaded.config.ci_parity?.globs ?? [];
  const testGlobs = loaded.config.paths.test_globs;
  const hasMemberParity = loaded.memberMap.some((m) => (m.parity_files?.length ?? 0) > 0);
  if (ciGlobs.length === 0 && !hasMemberParity) {
    for (const s of slices) s.parity_files = [];
    return;
  }
  const tree = ctx.trunkTree ?? listTreeEntries(repoRoot, trunkSha);
  const allCiParityFiles = ciGlobs.length > 0
    ? [...tree.keys()].filter((p) => matchesAnyGlob(p, ciGlobs)).sort()
    : [];
  const addedPaths = new Set(
    diffEntries
      .filter((d) => d.status === 'A' || (d.status.startsWith('R') && d.oldPath !== d.path))
      .map((d) => d.path),
  );
  const landedAt = new Map<string, number>();
  slices.forEach((s, i) => {
    for (const f of s.files) if (!landedAt.has(f)) landedAt.set(f, i);
    for (const fp of s.file_parts ?? []) if (!landedAt.has(fp.path)) landedAt.set(fp.path, i);
  });

  const targets: TestAttachmentTarget[] = slices.map((s) => {
    const partPaths = (s.file_parts ?? []).map((p) => p.path);
    const touched = [...new Set([...s.files, ...partPaths, ...s.deleted_files])];
    const sourceFiles = touched.filter((f) => !matchesAnyGlob(f, testGlobs));
    const explicit = new Set<string>();
    const explicitCovered = new Set<string>();
    for (const m of loaded.memberMap) {
      if (!m.parity_files || m.parity_files.length === 0) continue;
      const memberSources = sourceFiles.filter((f) => matchesAnyGlob(f, m.paths));
      if (memberSources.length === 0) continue;
      for (const pf of m.parity_files) {
        if (tree.has(pf)) explicit.add(pf);
      }
      for (const sf of memberSources) explicitCovered.add(sf);
    }
    return {
      id: s.id,
      sourceFiles,
      explicitParityFiles: [...explicit].sort(),
      explicitCoveredSources: [...explicitCovered],
      alreadyIncludedFiles: s.files,
    };
  });

  const assoc = associateTestsToTargets({
    repoRoot,
    treeEntries: tree,
    targets,
    ciParityGlobs: ciGlobs,
    candidateTestFiles: allCiParityFiles,
  });

  slices.forEach((s, i) => {
    const associated = assoc.targetParityFiles.get(s.id) ?? [];
    const raw = associated.length > 0 || targets[i]!.sourceFiles.length > 0
      ? associated
      : s.files.filter((f) => ciGlobs.length > 0 && matchesAnyGlob(f, ciGlobs));
    const available = raw.filter((pf) => !addedPaths.has(pf) || (landedAt.get(pf) ?? Number.POSITIVE_INFINITY) <= i);
    s.parity_files = [...new Set(available)].sort();
    const deps = new Set(s.depends_on_slices);
    for (const pf of s.parity_files) {
      if (!addedPaths.has(pf)) continue;
      const ownerIdx = landedAt.get(pf);
      if (ownerIdx !== undefined && ownerIdx < i) deps.add(slices[ownerIdx]!.id);
    }
    s.depends_on_slices = [...deps].sort((a, b) => sliceIndexFromId(a) - sliceIndexFromId(b) || a.localeCompare(b));
  });
}

export function computeMissingParitySlices(
  slices: readonly SliceSpec[],
  loaded: LoadedPortConfig,
  isCountedSource: (p: string, cfg: PortPathsConfig) => boolean,
): string[] {
  const requireParity = Boolean(loaded.config.ci_parity) && loaded.config.ci_parity?.require_per_slice !== false;
  if (!requireParity) return [];
  return slices
    .filter((s) => {
      const touchesSource =
        s.source_lines > 0 ||
        (s.members.some((m) => !m.startsWith('tests:')) &&
          [...s.files, ...s.deleted_files, ...(s.file_parts ?? []).map((fp) => fp.path)].some((f) =>
            isCountedSource(f, loaded.config.paths),
          ));
      return touchesSource && s.parity_files.length === 0;
    })
    .map((s) => s.id);
}

export function validateResumeSlicesInventory(
  resumed: readonly SliceSpec[],
  expected: readonly SliceSpec[],
  trunkTree: ReadonlyMap<string, TreeEntry>,
): void {
  const expectedPresent = new Set<string>();
  const expectedDeleted = new Set<string>();
  for (const s of expected) {
    for (const f of s.files) expectedPresent.add(f);
    for (const fp of s.file_parts ?? []) expectedPresent.add(fp.path);
    for (const d of s.deleted_files) expectedDeleted.add(d);
  }
  const seenFiles = new Set<string>();
  const seenDeletes = new Set<string>();
  const partsByPath = new Map<string, Array<{ sliceIdx: number; part: SliceFilePart }>>();
  resumed.forEach((s, sliceIdx) => {
    if (!s || !Array.isArray(s.files) || !Array.isArray(s.deleted_files)) {
      throw new PortError('PORT_USAGE', '--verify-resume plan contains a malformed slice entry; run plan --verify without it');
    }
    for (const f of s.files) {
      if (typeof f !== 'string' || seenFiles.has(f)) {
        throw new PortError('PORT_USAGE', '--verify-resume plan has duplicate or invalid file entry; run plan --verify without it');
      }
      seenFiles.add(f);
    }
    for (const d of s.deleted_files) {
      if (typeof d !== 'string' || seenDeletes.has(d)) {
        throw new PortError('PORT_USAGE', '--verify-resume plan has duplicate or invalid deleted file entry; run plan --verify without it');
      }
      seenDeletes.add(d);
    }
    for (const fp of s.file_parts ?? []) {
      if (!fp || typeof fp.path !== 'string' || typeof fp.patch !== 'string' || !Number.isInteger(fp.part_index) || fp.part_index < 1) {
        throw new PortError('PORT_USAGE', '--verify-resume plan contains a malformed file_parts entry; run plan --verify without it');
      }
      const arr = partsByPath.get(fp.path) ?? [];
      arr.push({ sliceIdx, part: fp });
      partsByPath.set(fp.path, arr);
    }
  });
  for (const [p, entries] of partsByPath) {
    if (seenFiles.has(p)) {
      throw new PortError('PORT_USAGE', '--verify-resume plan lists ' + p + ' as both whole file and file_parts; run plan --verify without it');
    }
    entries.forEach((e, idx) => {
      if (e.part.part_index !== idx + 1 || (e.part.total_parts !== undefined && e.part.total_parts !== entries.length)) {
        throw new PortError('PORT_USAGE', '--verify-resume plan has incomplete or out-of-order file_parts for ' + p + '; run plan --verify without it');
      }
    });
    const last = entries[entries.length - 1]!.part;
    if (last.expected_blob_oid && last.expected_blob_oid !== trunkTree.get(p)?.oid) {
      throw new PortError('PORT_USAGE', '--verify-resume plan file_parts for ' + p + ' do not match trunk; run plan --verify without it');
    }
  }
  const resumedPresent = new Set<string>([...seenFiles, ...partsByPath.keys()]);
  const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((x) => b.has(x));
  if (!sameSet(resumedPresent, expectedPresent) || !sameSet(seenDeletes, expectedDeleted)) {
    throw new PortError('PORT_USAGE', '--verify-resume plan does not cover the current migration inventory; run plan --verify without it');
  }
}

const RUNTIME_CRASH_RE =
  /(?:^\s+at\s+(?:.*\()?[^()\n]+:\d+(?::\d+)?\)?\s*$|^Traceback \(most recent call last\):|^thread '[^']*' panicked at|^panic:|\bFATAL ERROR:|\bJavaScript heap out of memory\b|\b(?:SyntaxError|ReferenceError|TypeError|RangeError|URIError|UnhandledPromiseRejection):)/m;

export function isExistingWorktreeFile(worktreeDir: string, rel: string): boolean {
  if (!rel || path.isAbsolute(rel) || rel.startsWith('node_modules/') || rel.includes('/node_modules/') || rel.split('/').includes('..')) {
    return false;
  }
  try {
    return fs.statSync(path.join(worktreeDir, rel)).isFile();
  } catch {
    return false;
  }
}

export function compilerErrorPaths(
  output: string,
  worktreeDir: string,
  resolve: (candidate: string) => string | null,
): { resolved: Set<string>; hasUnresolved: boolean } {
  const resolved = new Set<string>();
  let hasUnresolved = false;
  const text = output.split(worktreeDir + '/').join('').split(worktreeDir + '\\').join('');
  const hasRustError = /^error(?:\[E\d+\])?:/m.test(text);
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.length > 2000 ? rawLine.slice(0, 2000) : rawLine;
    const m =
      /^\s*(.+?)\(\d+,\d+\):\s*error\b/i.exec(line) ??
      /^\s*([^:\r\n]+?):\d+(?::\d+)?:\s*(?:fatal\s+)?error\b/i.exec(line) ??
      (hasRustError ? /^\s*-->\s*([^:\r\n]+?):\d+(?::\d+)?/.exec(line) : null);
    if (!m) continue;
    const clean = m[1]!.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!clean) { hasUnresolved = true; continue; }
    if (clean.startsWith('node_modules/') || clean.includes('/node_modules/')) continue;
    if (clean.split('/').includes('..')) { hasUnresolved = true; continue; }
    const hit = resolve(clean);
    if (hit) resolved.add(hit);
    else hasUnresolved = true;
  }
  return { resolved, hasUnresolved };
}

export function failsInVerifyScope(opts: {
  verifyScope: 'all' | 'port_paths' | undefined;
  verifyCmd?: CommandSpec;
  res: AdapterRunResult;
  output: string;
  worktreeDir: string;
  resolve: (candidate: string) => string | null;
  diagnosticPaths: Iterable<string>;
  isCounted: (relPath: string) => boolean;
}): boolean {
  if ((opts.verifyScope ?? 'all') === 'all' || (opts.verifyCmd && verifyCmdRequiresFullExit(opts.verifyCmd))) return true;
  if (opts.res.signalCode !== null || opts.res.exitCode === null || opts.res.exitCode >= 128 || opts.res.stdoutTruncated || opts.res.stderrTruncated) return true;
  if (RUNTIME_CRASH_RE.test(opts.output)) return true;
  for (const p of opts.diagnosticPaths) if (opts.isCounted(p)) return true;
  const { resolved, hasUnresolved } = compilerErrorPaths(opts.output, opts.worktreeDir, opts.resolve);
  if (hasUnresolved || resolved.size === 0) return true;
  return [...resolved].some((p) => opts.isCounted(p));
}
