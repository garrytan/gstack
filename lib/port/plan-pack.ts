import { buildCutRecipe } from './plan-scc';
import type { OversizedScc, PlanResult, SliceFilePart, SliceSpec, SliceUnit } from './types';

export function packSccsIntoSlices(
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
        const sortedByLines = [...comp].sort((a, b) => (units.get(a)?.source_lines ?? 0) - (units.get(b)?.source_lines ?? 0) || a.localeCompare(b));
        let from = sortedByLines[0]!;
        let to = sortedByLines[1]!;
        for (const u of sortedByLines) {
          const hit = [...(edges.get(u) ?? [])].filter((d) => d !== u && compSet.has(d)).sort()[0];
          if (hit) { from = u; to = hit; break; }
        }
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
    const parts = curFileParts.length > 0 ? [...curFileParts].sort((a, b) => a.path.localeCompare(b.path) || a.part_index - b.part_index) : undefined;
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
