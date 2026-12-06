import { buildCutRecipe } from './plan-scc';
import { matchesAnyGlob } from './git';
import { PortError, type LineCountMode, type PlanResult, type PortPlanHints, type SliceFilePart, type SliceSpec } from './types';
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
  terminal?: boolean;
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

/** Inserts items at the front of the slice at `index`, or of a new slice there when strictness differs or none exists. */
export function placeAtFront(slices: WorkSlice[], index: number, items: readonly VerifyItem[]): void {
  if (items.length === 0) return;
  const strict = items.some((it) => it.strict);
  const target = slices[index];
  if (target && target.strict === strict && !target.tree) {
    target.items.unshift(...items);
    return;
  }
  slices.splice(Math.min(index, slices.length), 0, { origin: null, strict, items: [...items] });
}

/** Keeps file parts in order: a part moved to `toIndex` drags along its later parts that sat in earlier slices. */
export function dragLaterParts(slices: WorkSlice[], moved: readonly VerifyItem[], fromIndex: number, toIndex: number): VerifyItem[] {
  const dragged: VerifyItem[] = [];
  for (let i = fromIndex; i < Math.min(toIndex, slices.length); i += 1) {
    const slice = slices[i]!;
    const hit = slice.items.filter((it) => it.kind === 'part' && !moved.includes(it) && moved.some((m) => m.kind === 'part' && m.path === it.path && m.part!.part_index < it.part!.part_index));
    if (hit.length === 0) continue;
    slice.items = slice.items.filter((it) => !hit.includes(it));
    dragged.push(...hit);
  }
  return dragged;
}

/** Moves trailing items of any slice over the cap into the next slice. The cap itself never moves. */
export function spillOverflow(slices: WorkSlice[], from: number, cap: number): void {
  for (let i = Math.max(0, from); i < slices.length; i += 1) {
    const slice = slices[i]!;
    if (slice.tree) continue;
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
    const tail = slice.items.filter((it) => grouped.includes(it));
    if (tail.length === slice.items.length) tail.shift();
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
  (hints.co_land ?? []).forEach((patterns, groupId) => {
    const members = slices.flatMap((s) => s.items.filter((it) => patterns.some((p) => matchHint(it, p))));
    if (members.length < 2) return;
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
    let movedCount = 0;
    for (let i = 0; i < last; i += 1) {
      const moving = slices[i]!.items.filter((it) => members.includes(it));
      if (moving.length === 0) continue;
      slices[i]!.items = slices[i]!.items.filter((it) => !moving.includes(it));
      slices[last]!.items.unshift(...moving);
      movedCount += moving.length;
    }
    if (movedCount > 0) notes.push('co_land group ' + groupId + ': moved ' + movedCount + ' item(s) into ' + (slices[last]!.origin?.id ?? 'slice ' + (last + 1)));
  });
  for (const rule of hints.land_after ?? []) {
    const anchors = slices.map((s, i) => (s.items.some((it) => matchHint(it, rule.after)) ? i : -1)).filter((i) => i >= 0);
    if (anchors.length === 0) continue;
    const anchor = Math.max(...anchors);
    for (let i = 0; i < anchor; i += 1) {
      const moving = bundleOf(slices[i]!, slices[i]!.items.filter((it) => matchHint(it, rule.path) && !matchHint(it, rule.after)));
      if (moving.length === 0) continue;
      slices[i]!.items = slices[i]!.items.filter((it) => !moving.includes(it));
      const dragged = dragLaterParts(slices, moving, i + 1, anchor);
      const target = slices[anchor]!;
      if (target.strict === moving.some((it) => it.strict)) target.items.push(...moving, ...dragged);
      else placeAtFront(slices, anchor + 1, [...moving, ...dragged]);
      notes.push('land_after: moved ' + moving.length + ' item(s) matching ' + rule.path + ' to land with or after ' + rule.after);
    }
  }
  spillOverflow(slices, 0, cap);
  return notes;
}

/** File parts for the regions each slice lands, built in slice order so every part applies on the one before it. */
function synthHunkParts(live: readonly WorkSlice[], lineMode: LineCountMode): Array<{ parts: SliceFilePart[]; hunkLines: number }> {
  const state = new Map<HunkFile, Set<number>>();
  const perSlice = live.map((s) => {
    const byFile = new Map<HunkFile, number[]>();
    for (const it of s.items) if (it.kind === 'hunk') byFile.set(it.hunk!.file, [...(byFile.get(it.hunk!.file) ?? []), it.hunk!.id]);
    return [...byFile].map(([hf, ids]) => {
      const prev = state.get(hf) ?? new Set<number>();
      const next = new Set([...prev, ...ids]);
      state.set(hf, next);
      return synthFilePart(hf, prev, next, lineMode);
    });
  });
  const synthPaths = new Set(perSlice.flat().map((p) => p.path));
  const all = live.map((s, i) => [...s.items.filter((it) => it.kind === 'part').map((it) => (synthPaths.has(it.path) ? { ...it.part! } : it.part!)), ...perSlice[i]!]);
  for (const filePath of synthPaths) {
    const chain = all.flat().filter((p) => p.path === filePath);
    chain.forEach((p, k) => {
      p.part_index = k + 1;
      p.total_parts = chain.length;
      p.part_id = filePath + (k === chain.length - 1 ? '#part-final' : '#part-' + String(k + 1));
    });
  }
  return all.map((parts, i) => ({ parts, hunkLines: perSlice[i]!.reduce((sum, p) => sum + p.lines, 0) }));
}

export function rebuildPlanSlices(
  slices: readonly WorkSlice[],
  ctx: { cutMode: SliceSpec['cut_mode']; mergeBase: string; trunkSha: string; lineMode: LineCountMode },
): SliceSpec[] {
  const live = slices.filter((s) => s.items.length > 0);
  const idOf = (i: number) => 'slice-' + String(i + 1).padStart(2, '0');
  const renamed = new Map<string, string>();
  live.forEach((s, i) => {
    if (s.origin && !renamed.has(s.origin.id)) renamed.set(s.origin.id, idOf(i));
  });
  const allParts = synthHunkParts(live, ctx.lineMode);
  return live.map((s, i) => {
    const files = s.items.filter((it) => it.kind === 'file').map((it) => it.path).sort();
    const deleted = s.items.flatMap((it) => (it.kind === 'delete' ? [it.path] : it.renamedFrom !== undefined ? [it.renamedFrom] : [])).sort();
    const { parts, hunkLines } = allParts[i]!;
    const strictItems = s.items.filter((it) => it.strict);
    const deps = (s.origin?.depends_on_slices ?? [])
      .map((d) => renamed.get(d))
      .filter((d): d is string => Boolean(d) && d! < idOf(i));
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
      depends_on_slices: [...new Set(deps)].sort(),
      parity_files: s.origin?.parity_files ?? [],
      cut_mode: ctx.cutMode,
      cut_commands: buildCutRecipe(ctx.cutMode, ctx.mergeBase, ctx.trunkSha, files, deleted, parts),
      verification: s.tree ? 'verified' as const : 'unverified' as const,
      ...(s.tree ? { verified_tree: s.tree } : {}),
    };
  });
}

export function markReadiness(slices: SliceSpec[]): string | null {
  const first = slices.findIndex((s) => s.verification !== 'verified');
  slices.forEach((s, i) => {
    s.ready_to_cut = first === -1 || i < first;
    if (!s.ready_to_cut) {
      s.verification = 'unverified';
      delete s.verified_tree;
    }
  });
  return first === -1 ? null : slices[first]!.id;
}
