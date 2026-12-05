import * as crypto from 'node:crypto';
import { applyPatch } from 'diff';
import {
  DEFAULT_MAX_BLOB_BYTES,
  expandRustUseTree,
  extractRustUsePaths,
  findRustCrateRoots,
  readTextBlobsBounded,
  resolveRustUseTarget,
  resolveTsSpecifier,
  stripCodeComments,
  type RustCrateRoot,
} from './name-deps';
import {
  classifyRustUseEdge,
  classifyTsNamespaceImportEdge,
  classifyTsSymbolImportEdge,
  collectReceiversForSymbol,
  extractTsNamedImports,
} from './name-deps-match';
import {
  diffExportMaps,
  escapeRegExp,
  extractRustPubItemMap,
  extractTsExportMap,
  type ChangedSymbolInfo,
  type ExportedSymbol,
} from './name-deps-symbols';
import {
  buildGitUnifiedPatch,
  buildIntraFileDepsAndPropagate,
  collectImportLocalNamesForFiles,
  decomposeFileEdits,
  isBalancedDelimiters,
  measureDiffPartLines,
  parsePatchRanges,
  renderDecomposedFile,
  type AtomicEditItem,
  type DecomposedFile,
} from './plan-hunk-parse';
import { orderUnitsWithSoftEdgeBreaking, tarjanScc, topoOrderSccs } from './plan-scc';
import type { GitDiffEntry, LineCountMode, MemberMapEntry, SliceFilePart, SliceUnit, TreeEntry } from './types';

const TS_JS_EXT_RE = /\.(?:[cm]?[tj]s|[tj]sx)$/i;
const RUST_EXT_RE = /\.rs$/i;

function isZeroOid(oid: string): boolean {
  return !oid || /^0+$/.test(oid);
}



function classifyStateOutgoingEdges(opts: {
  filePath: string;
  stateText: string;
  lang: 'ts' | 'rust';
  treePaths: ReadonlySet<string>;
  crateRoots: readonly RustCrateRoot[];
  changedExportsByFile: ReadonlyMap<string, Map<string, ChangedSymbolInfo>>;
  newFiles: ReadonlySet<string>;
}): { hard: Set<string>; soft: Set<string> } {
  const { filePath, stateText, lang, treePaths, crateRoots, changedExportsByFile, newFiles } = opts;
  const hard = new Set<string>();
  const soft = new Set<string>();
  const record = (target: string, strength: 'hard' | 'soft') => {
    if (!target || target === filePath) return;
    if (strength === 'hard') {
      hard.add(target);
      soft.delete(target);
    } else if (!hard.has(target)) {
      soft.add(target);
    }
  };
  const clean = stripCodeComments(stateText, lang);
  if (lang === 'ts') {
    for (const imp of extractTsNamedImports(clean)) {
      const target = resolveTsSpecifier(filePath, imp.specifier, treePaths);
      if (!target || target === filePath) continue;
      if (newFiles.has(target)) {
        record(target, 'hard');
        continue;
      }
      const changedSyms = changedExportsByFile.get(target);
      if (!changedSyms || changedSyms.size === 0) continue;
      for (const b of imp.bindings) {
        const info = changedSyms.get(b.imported);
        if (info) record(target, classifyTsSymbolImportEdge(clean, b.localName, info, imp.isReExport));
      }
      if (imp.isDefault) {
        const info = changedSyms.get('default');
        if (info) record(target, classifyTsSymbolImportEdge(clean, imp.defaultLocal ?? 'default', info, imp.isReExport));
      }
      if (imp.isNamespace) {
        const ns = classifyTsNamespaceImportEdge(clean, imp, changedSyms, false);
        if (ns) record(target, ns);
      }
    }
  } else {
    for (const useTarget of extractRustUsePaths(clean)) {
      for (const resolved of resolveRustUseTarget(filePath, useTarget, treePaths, crateRoots)) {
        if (resolved.file === filePath) continue;
        const strength = classifyRustUseEdge(
          clean,
          resolved,
          changedExportsByFile.get(resolved.file),
          newFiles.has(resolved.file),
        );
        if (strength) record(resolved.file, strength);
      }
    }
  }
  return { hard, soft };
}

function stateAddsRequiredMembers(
  baseExports: ReadonlyMap<string, ExportedSymbol>,
  stateText: string,
  lang: 'ts' | 'rust',
): boolean {
  const clean = stripCodeComments(stateText, lang);
  const stateExports =
    lang === 'rust'
      ? extractRustPubItemMap(clean, (expr) => expandRustUseTree(expr, []))
      : extractTsExportMap(clean);
  const diff = diffExportMaps(baseExports, stateExports);
  for (const info of diff.values()) {
    if (info.change === 'modified' && info.addedRequiredMembers.size > 0) return true;
  }
  return false;
}

function findCoupledEditIds(opts: {
  filePath: string;
  baseText: string;
  trunkText: string;
  decomposed: DecomposedFile;
  otherSccFiles: ReadonlySet<string>;
  indirectSccFiles: ReadonlySet<string>;
  changedExportsByFile: ReadonlyMap<string, Map<string, ChangedSymbolInfo>>;
  newFiles: ReadonlySet<string>;
  lang: 'ts' | 'rust';
  treePaths: ReadonlySet<string>;
}): { coupled: Set<number>; intraDeps: Map<number, Set<number>> } {
  const { filePath, baseText, trunkText, decomposed, otherSccFiles, indirectSccFiles, changedExportsByFile, newFiles, lang, treePaths } = opts;
  const sccForbiddenIdents = new Set<string>();
  const modifiedSccRefs: Array<{ localName: string; info: ChangedSymbolInfo; baseReceivers: Set<string> }> = [];
  const baseClean = stripCodeComments(baseText, lang);
  const directImportTargets = new Set<string>();
  const indirectMemberNames = new Set<string>();

  if (lang === 'ts') {
    const baseBindings = collectImportLocalNamesForFiles(baseClean, filePath, otherSccFiles, treePaths);
    const trunkBindings = collectImportLocalNamesForFiles(stripCodeComments(trunkText, 'ts'), filePath, otherSccFiles, treePaths);
    for (const [localName, b] of trunkBindings) {
      directImportTargets.add(b.target);
      if (!baseBindings.has(localName) || newFiles.has(b.target)) {
        sccForbiddenIdents.add(localName);
        continue;
      }
      const changedSyms = changedExportsByFile.get(b.target);
      if (!changedSyms) continue;
      if (b.isNamespace) {
        for (const [sym, info] of changedSyms) {
          if (info.change === 'added') sccForbiddenIdents.add(localName);
          else {
            const ref = localName + '.' + sym;
            modifiedSccRefs.push({ localName: ref, info, baseReceivers: collectReceiversForSymbol(baseClean, ref).receivers });
          }
        }
      } else {
        const info = changedSyms.get(b.imported);
        if (!info) continue;
        if (info.change === 'added') sccForbiddenIdents.add(localName);
        else modifiedSccRefs.push({ localName, info, baseReceivers: collectReceiversForSymbol(baseClean, localName).receivers });
      }
    }
  } else {
    for (const other of otherSccFiles) {
      for (const sym of changedExportsByFile.get(other)?.keys() ?? []) sccForbiddenIdents.add(sym);
    }
  }

  for (const ind of indirectSccFiles) {
    if (directImportTargets.has(ind)) continue;
    for (const info of changedExportsByFile.get(ind)?.values() ?? []) {
      for (const m of info.addedMembers) indirectMemberNames.add(m);
      for (const m of info.changedMembers) indirectMemberNames.add(m);
    }
  }
  const indirectDotRe =
    indirectMemberNames.size > 0
      ? new RegExp(`(?:\\??\\.\\s*(?:${[...indirectMemberNames].map(escapeRegExp).join('|')})(?![A-Za-z0-9_$]))`)
      : null;
  for (const ed of decomposed.edits) {
    if (ed.isImport && ed.importTarget && otherSccFiles.has(ed.importTarget)) {
      for (const name of ed.boundNames) sccForbiddenIdents.add(name);
    }
  }

  const coupled = new Set<number>();
  for (const ed of decomposed.edits) {
    if (ed.isShell) continue;
    if (!ed.peelableByStructure) {
      coupled.add(ed.id);
      continue;
    }
    if (ed.isImport) {
      if (ed.isSideEffectImport || (ed.importTarget && otherSccFiles.has(ed.importTarget))) {
        coupled.add(ed.id);
      }
      continue;
    }
    let touchesScc = false;
    for (const ident of ed.referencedIdents) {
      if (sccForbiddenIdents.has(ident)) {
        touchesScc = true;
        break;
      }
    }
    if (!touchesScc && indirectDotRe && indirectDotRe.test(stripCodeComments(ed.newText, lang))) {
      touchesScc = true;
    }
    if (!touchesScc && lang === 'ts' && modifiedSccRefs.length > 0) {
      const cleanEd = stripCodeComments(ed.newText, 'ts');
      for (const { localName, info, baseReceivers } of modifiedSccRefs) {
        if (classifyTsSymbolImportEdge(cleanEd, localName, info, false) === 'hard') {
          touchesScc = true;
          break;
        }
        const hardMembers = [...info.addedMembers, ...info.changedMembers];
        if (hardMembers.length > 0 && baseReceivers.size > 0) {
          const recvAlt = [...baseReceivers].map(escapeRegExp).join('|');
          const memAlt = hardMembers.map(escapeRegExp).join('|');
          if (new RegExp(`(?:this\\.)?(?:${recvAlt})\\s*\\??\\.\\s*(?:${memAlt})(?![A-Za-z0-9_$])`).test(cleanEd)) {
            touchesScc = true;
            break;
          }
        }
      }
    }
    if (touchesScc) coupled.add(ed.id);
  }

  const intraDeps = buildIntraFileDepsAndPropagate(baseClean, decomposed.edits, coupled);
  return { coupled, intraDeps };
}

function attachNeededImports(
  decomposed: DecomposedFile,
  selectedIds: Set<number>,
  coupled: ReadonlySet<number>,
): void {
  const usedIdents = new Set<string>();
  for (const ed of decomposed.edits) {
    if (!ed.isImport && selectedIds.has(ed.id)) {
      for (const ident of ed.referencedIdents) usedIdents.add(ident);
    }
  }
  for (const ed of decomposed.edits) {
    if (!ed.isImport || coupled.has(ed.id)) continue;
    if (ed.boundNames.some((n) => usedIdents.has(n))) selectedIds.add(ed.id);
  }
}

function packPeelableBatches(opts: {
  decomposed: DecomposedFile;
  coupled: ReadonlySet<number>;
  intraDeps: ReadonlyMap<number, Set<number>>;
  cap: number;
  otherSccLines: number;
}): Array<Set<number>> | null {
  const { decomposed, coupled, intraDeps, cap, otherSccLines } = opts;
  const editById = new Map<number, AtomicEditItem>();
  const shellIds: number[] = [];
  const peelableIds: number[] = [];
  let coupledLines = 0;

  for (const ed of decomposed.edits) {
    editById.set(ed.id, ed);
    if (ed.isShell) shellIds.push(ed.id);
    else if (coupled.has(ed.id)) coupledLines += ed.lines;
    else if (!ed.isImport && ed.peelableByStructure) peelableIds.push(ed.id);
  }
  if (peelableIds.length === 0) return null;

  const peelSet = new Set(peelableIds);
  const strDeps = new Map<string, Set<string>>();
  for (const id of peelableIds) {
    const s = new Set<string>();
    for (const d of intraDeps.get(id) ?? []) {
      if (peelSet.has(d)) s.add(String(d));
    }
    strDeps.set(String(id), s);
  }
  const orderedGroups = topoOrderSccs(
    tarjanScc(peelableIds.map(String), strDeps),
    strDeps,
  ).map((g) => g.map((x) => Number.parseInt(x, 10)).sort((a, b) => a - b));

  const shellLines = shellIds.reduce((sum, id) => sum + (editById.get(id)?.lines ?? 0), 0);
  const totalPeelableLines = peelableIds.reduce((sum, id) => sum + (editById.get(id)?.lines ?? 0), 0);
  const groupsWithLines = orderedGroups.map((ids) => ({
    ids,
    lines: ids.reduce((s, id) => s + (editById.get(id)?.lines ?? 0), 0),
  }));

  const nonCoupledImports = decomposed.edits.filter((e) => e.isImport && !coupled.has(e.id));
  const includedImports = new Set<number>();
  const extraImportIdsFor = (ids: readonly number[]): number[] => {
    const used = new Set<string>();
    for (const id of ids) {
      for (const ident of editById.get(id)?.referencedIdents ?? []) used.add(ident);
    }
    const added: number[] = [];
    for (const imp of nonCoupledImports) {
      if (!includedImports.has(imp.id) && imp.boundNames.some((n) => used.has(n))) added.push(imp.id);
    }
    return added;
  };

  const prefixBatches: Array<Set<number>> = [];
  let curBatch = new Set<number>();
  let curLines = 0;
  let peeledSoFar = 0;

  for (let gi = 0; gi < groupsWithLines.length; gi++) {
    const g = groupsWithLines[gi]!;
    const remainingPeelable = totalPeelableLines - peeledSoFar;
    const isLastGroup = gi === groupsWithLines.length - 1;
    if (coupledLines === 0 && isLastGroup && prefixBatches.length > 0) break;
    if (coupledLines === 0 && isLastGroup && curBatch.size > 0) {
      prefixBatches.push(curBatch);
      curBatch = new Set();
      curLines = 0;
      break;
    }
    if (prefixBatches.length > 0 && remainingPeelable + coupledLines + otherSccLines <= cap) break;
    const baseOverhead = prefixBatches.length === 0 && decomposed.isNewFile ? shellLines : 0;
    const newImps = extraImportIdsFor(g.ids);
    const impLines = newImps.reduce((s, id) => s + (editById.get(id)?.lines ?? 0), 0);
    if (curBatch.size > 0 && baseOverhead + curLines + g.lines + impLines > cap) {
      prefixBatches.push(curBatch);
      curBatch = new Set();
      curLines = 0;
      if (remainingPeelable + coupledLines + otherSccLines <= cap) break;
    }
    if (baseOverhead + g.lines + impLines > cap) return null;
    for (const id of g.ids) curBatch.add(id);
    for (const id of newImps) includedImports.add(id);
    curLines += g.lines + impLines;
    peeledSoFar += g.lines;
  }
  if (curBatch.size > 0) {
    const remainingAfterCur = totalPeelableLines - peeledSoFar;
    if (coupledLines > 0 || remainingAfterCur > 0) {
      prefixBatches.push(curBatch);
    }
  }
  if (prefixBatches.length === 0) return null;

  const cumulativeStates: Array<Set<number>> = [];
  const running = new Set<number>(shellIds);
  for (const batch of prefixBatches) {
    for (const id of batch) running.add(id);
    const snap = new Set<number>(running);
    attachNeededImports(decomposed, snap, coupled);
    cumulativeStates.push(snap);
  }
  const allIds = new Set<number>(decomposed.edits.map((e) => e.id));
  const lastPrefix = cumulativeStates[cumulativeStates.length - 1]!;
  if (lastPrefix.size >= allIds.size) return null;
  cumulativeStates.push(allIds);
  return cumulativeStates;
}

interface VerifiedFileSplit {
  filePath: string;
  parts: SliceFilePart[];
  prefixOutgoing: Array<{ hard: Set<string>; soft: Set<string> }>;
}

function computeGitBlobOid(text: string, oidLength: number): string | undefined {
  const alg = oidLength === 40 ? 'sha1' : oidLength === 64 ? 'sha256' : null;
  if (!alg) return undefined;
  const body = Buffer.from(text, 'utf8');
  return crypto.createHash(alg).update(`blob ${body.length}\0`).update(body).digest('hex');
}

function buildAndVerifyFileSplit(opts: {
  filePath: string;
  isNewFile: boolean;
  oldMode: string;
  newMode: string;
  expectedTrunkOid: string;
  baseText: string;
  trunkText: string;
  decomposed: DecomposedFile;
  states: ReadonlyArray<Set<number>>;
  lineMode: LineCountMode;
  cap: number;
  otherSccFiles: ReadonlySet<string>;
  changedExportsByFile: ReadonlyMap<string, Map<string, ChangedSymbolInfo>>;
  newFiles: ReadonlySet<string>;
  lang: 'ts' | 'rust';
  treePaths: ReadonlySet<string>;
  crateRoots: readonly RustCrateRoot[];
  fileHasRequiredEdgeToScc: boolean;
}): VerifiedFileSplit | null {
  const {
    filePath,
    isNewFile,
    oldMode,
    newMode,
    expectedTrunkOid,
    baseText,
    trunkText,
    decomposed,
    states,
    lineMode,
    cap,
    otherSccFiles,
    changedExportsByFile,
    newFiles,
    lang,
    treePaths,
    crateRoots,
    fileHasRequiredEdgeToScc,
  } = opts;
  const totalParts = states.length;
  if (totalParts < 2) return null;

  const trunkBalanced = isBalancedDelimiters(trunkText, lang);
  const baseExports: Map<string, ExportedSymbol> | null = fileHasRequiredEdgeToScc
    ? lang === 'rust'
      ? extractRustPubItemMap(stripCodeComments(baseText, 'rust'), (expr) => expandRustUseTree(expr, []))
      : extractTsExportMap(stripCodeComments(baseText, 'ts'))
    : null;

  const parts: SliceFilePart[] = [];
  const prefixOutgoing: Array<{ hard: Set<string>; soft: Set<string> }> = [];
  let prevText = baseText;
  let prevIds = new Set<number>();

  for (let i = 0; i < totalParts; i++) {
    const curIds = states[i]!;
    const isFinal = i === totalParts - 1;
    const nextText = renderDecomposedFile(decomposed, curIds);
    if (isFinal && nextText !== trunkText) return null;
    if (nextText === prevText) return null;
    if (trunkBalanced && !isBalancedDelimiters(nextText, lang)) return null;

    const lines = measureDiffPartLines(prevText, nextText, lineMode);
    if (lines <= 0 || lines > cap) return null;

    const patch = buildGitUnifiedPatch(
      filePath,
      isNewFile && i === 0,
      prevText,
      nextText,
      i === 0 ? { oldMode, newMode } : { newMode },
    );
    const applied = applyPatch(prevText, patch);
    if (applied === false || applied !== nextText) return null;
    const expectedBlobOid = computeGitBlobOid(nextText, expectedTrunkOid.length);
    if (isFinal && expectedBlobOid && expectedBlobOid !== expectedTrunkOid) return null;

    if (!isFinal) {
      if (baseExports && stateAddsRequiredMembers(baseExports, nextText, lang)) return null;
      const outEdges = classifyStateOutgoingEdges({
        filePath,
        stateText: nextText,
        lang,
        treePaths,
        crateRoots,
        changedExportsByFile,
        newFiles,
      });
      for (const h of outEdges.hard) {
        if (otherSccFiles.has(h)) return null;
      }
      prefixOutgoing.push(outEdges);
    }

    const members: string[] = [];
    for (const ed of decomposed.edits) {
      if (curIds.has(ed.id) && !prevIds.has(ed.id) && ed.declaredName && !members.includes(ed.declaredName)) {
        members.push(ed.declaredName);
      }
    }
    const partSuffix = isFinal ? 'part-final' : 'part-' + String(i + 1);
    parts.push({
      path: filePath,
      part_id: filePath + '#' + partSuffix,
      part_index: i + 1,
      total_parts: totalParts,
      lines,
      members,
      ranges: parsePatchRanges(patch),
      patch,
      ...(expectedBlobOid ? { expected_blob_oid: expectedBlobOid } : {}),
      expected_mode: newMode,
    });
    prevText = nextText;
    prevIds = curIds;
  }

  if (prevText !== trunkText) return null;
  return { filePath, parts, prefixOutgoing };
}

function trySplitSingleFile(opts: {
  repoRoot: string;
  entry: GitDiffEntry;
  otherSccFiles: ReadonlySet<string>;
  indirectSccFiles: ReadonlySet<string>;
  otherSccLines: number;
  cap: number;
  lineMode: LineCountMode;
  treePaths: ReadonlySet<string>;
  crateRoots: readonly RustCrateRoot[];
  changedExportsByFile: ReadonlyMap<string, Map<string, ChangedSymbolInfo>>;
  newFiles: ReadonlySet<string>;
  fileHasRequiredEdgeToScc: boolean;
}): VerifiedFileSplit | null {
  const { repoRoot, entry, otherSccFiles, indirectSccFiles, otherSccLines, cap, lineMode, treePaths, crateRoots, changedExportsByFile, newFiles, fileHasRequiredEdgeToScc } = opts;
  if (entry.status === 'D' || entry.status.startsWith('R') || entry.binary || entry.symlink) return null;
  if (/[\r\n\t"\\]/.test(entry.path)) return null;
  const lang: 'ts' | 'rust' | null = TS_JS_EXT_RE.test(entry.path) ? 'ts' : RUST_EXT_RE.test(entry.path) ? 'rust' : null;
  if (!lang) return null;

  const isNewFile = entry.status === 'A' || isZeroOid(entry.oldOid);
  const isRegMode = (m: string) => m === '100644' || m === '100755';
  if (!isRegMode(entry.newMode) || (!isNewFile && !isRegMode(entry.oldMode))) return null;
  const oids = isNewFile ? [entry.newOid] : [entry.oldOid, entry.newOid];
  const blobs = readTextBlobsBounded(repoRoot, oids, DEFAULT_MAX_BLOB_BYTES);
  const trunkText = blobs.get(entry.newOid);
  const baseText = isNewFile ? '' : blobs.get(entry.oldOid);
  if (trunkText === undefined || baseText === undefined) return null;

  const decomposed = decomposeFileEdits(baseText, trunkText, isNewFile, lang, entry.path, treePaths);
  if (!decomposed) return null;
  if (renderDecomposedFile(decomposed, new Set()) !== baseText) return null;
  if (renderDecomposedFile(decomposed, new Set(decomposed.edits.map((e) => e.id))) !== trunkText) return null;

  const { coupled, intraDeps } = findCoupledEditIds({
    filePath: entry.path,
    baseText,
    trunkText,
    decomposed,
    otherSccFiles,
    indirectSccFiles,
    changedExportsByFile,
    newFiles,
    lang,
    treePaths,
  });
  const states = packPeelableBatches({ decomposed, coupled, intraDeps, cap, otherSccLines });
  if (!states) return null;

  return buildAndVerifyFileSplit({
    filePath: entry.path,
    isNewFile,
    oldMode: entry.oldMode,
    newMode: entry.newMode,
    expectedTrunkOid: entry.newOid,
    baseText,
    trunkText,
    decomposed,
    states,
    lineMode,
    cap,
    otherSccFiles,
    changedExportsByFile,
    newFiles,
    lang,
    treePaths,
    crateRoots,
    fileHasRequiredEdgeToScc,
  });
}

function applyFileSplitToGraph(opts: {
  origUnitId: string;
  origUnit: SliceUnit;
  split: VerifiedFileSplit;
  units: Map<string, SliceUnit>;
  hardEdges: Map<string, Set<string>>;
  softEdges: Map<string, Set<string>>;
  fileToUnitId: Map<string, string>;
}): void {
  const { origUnitId, origUnit, split, units, hardEdges, softEdges, fileToUnitId } = opts;
  const origOutHard = new Set(hardEdges.get(origUnitId) ?? []);
  const origOutSoft = new Set(softEdges.get(origUnitId) ?? []);
  units.delete(origUnitId);
  hardEdges.delete(origUnitId);
  softEdges.delete(origUnitId);

  const strictSuffix = origUnitId.endsWith(':strict') ? ':strict' : '';
  const baseUnitPrefix = strictSuffix ? origUnitId.slice(0, -strictSuffix.length) : origUnitId;
  const partUnitIds: string[] = [];

  for (let i = 0; i < split.parts.length; i++) {
    const part = split.parts[i]!;
    const isFinal = i === split.parts.length - 1;
    const partTag = isFinal ? '#part-final' : '#part-' + String(i + 1);
    const pid = baseUnitPrefix + partTag + strictSuffix;
    partUnitIds.push(pid);
    units.set(pid, {
      id: pid,
      files: [],
      file_parts: [part],
      deleted_files: [],
      source_lines: part.lines,
      excluded_lines: 0,
      strict: origUnit.strict,
      strict_reasons: [...origUnit.strict_reasons],
      depends_on: [],
      parity_files: isFinal ? [...origUnit.parity_files] : [],
    });
    hardEdges.set(pid, new Set());
    softEdges.set(pid, new Set());
  }

  const finalId = partUnitIds[partUnitIds.length - 1]!;
  fileToUnitId.set(split.filePath, finalId);

  for (let i = 1; i < partUnitIds.length; i++) {
    hardEdges.get(partUnitIds[i]!)!.add(partUnitIds[i - 1]!);
  }
  for (let i = 0; i < split.prefixOutgoing.length; i++) {
    const pid = partUnitIds[i]!;
    const out = split.prefixOutgoing[i]!;
    for (const hFile of out.hard) {
      const tu = fileToUnitId.get(hFile);
      if (tu && tu !== pid) hardEdges.get(pid)!.add(tu);
    }
    for (const sFile of out.soft) {
      const tu = fileToUnitId.get(sFile);
      if (tu && tu !== pid && !hardEdges.get(pid)!.has(tu)) softEdges.get(pid)!.add(tu);
    }
  }
  for (const dep of origOutHard) {
    if (dep !== origUnitId && units.has(dep)) hardEdges.get(finalId)!.add(dep);
  }
  for (const dep of origOutSoft) {
    if (dep !== origUnitId && units.has(dep) && !hardEdges.get(finalId)!.has(dep)) softEdges.get(finalId)!.add(dep);
  }
  for (const [u, deps] of hardEdges) {
    if (deps.delete(origUnitId) && u !== finalId) deps.add(finalId);
  }
  for (const [u, deps] of softEdges) {
    if (deps.delete(origUnitId) && u !== finalId && !hardEdges.get(u)?.has(finalId)) deps.add(finalId);
  }
}

export function splitOversizedSccFileHunks(opts: {
  repoRoot: string;
  units: Map<string, SliceUnit>;
  diffEntries: readonly GitDiffEntry[];
  trunkTree: ReadonlyMap<string, TreeEntry>;
  memberMap: readonly MemberMapEntry[];
  hardEdges: Map<string, Set<string>>;
  softEdges: Map<string, Set<string>>;
  fileHardEdges?: ReadonlyMap<string, Set<string>>;
  changedExportsByFile?: ReadonlyMap<string, Map<string, ChangedSymbolInfo>>;
  newFiles?: ReadonlySet<string>;
  cap: number;
  lineMode: LineCountMode;
  initialOrdered: { sccs: string[][]; effectiveEdges: Map<string, Set<string>> };
}): { sccs: string[][]; effectiveEdges: Map<string, Set<string>> } {
  const { repoRoot, units, diffEntries, trunkTree, memberMap, hardEdges, softEdges, changedExportsByFile, newFiles, cap, lineMode } = opts;
  let ordered = opts.initialOrdered;
  if (!changedExportsByFile || !newFiles) return ordered;

  const entryByPath = new Map<string, GitDiffEntry>();
  for (const e of diffEntries) entryByPath.set(e.path, e);

  const memberIdsWithExplicitDeps = new Set<string>();
  for (const m of memberMap) {
    if ((m.depends_on?.length ?? 0) > 0) {
      memberIdsWithExplicitDeps.add(m.id);
      for (const dep of m.depends_on ?? []) memberIdsWithExplicitDeps.add(dep);
    }
  }

  const treePaths = new Set(trunkTree.keys());
  const crateRoots = findRustCrateRoots(treePaths);
  const fileToUnitId = new Map<string, string>();
  for (const [uid, u] of units) {
    for (const f of u.files) fileToUnitId.set(f, uid);
  }
  const minSplitLines = Math.min(500, Math.max(10, Math.ceil(cap * 0.2)));
  const attemptedFiles = new Set<string>();

  while (true) {
    let splitAny = false;
    for (const comp of ordered.sccs) {
      if (comp.length <= 1) continue;
      const compLines = comp.reduce((s, id) => s + (units.get(id)?.source_lines ?? 0), 0);
      const hasStrict = comp.some((id) => Boolean(units.get(id)?.strict));
      const hasNonStrict = comp.some((id) => !units.get(id)?.strict);
      if (compLines <= cap || (hasStrict && hasNonStrict)) continue;

      const sccFiles = new Set<string>();
      for (const uid of comp) {
        const u = units.get(uid);
        if (!u) continue;
        for (const f of u.files) sccFiles.add(f);
        for (const fp of u.file_parts ?? []) sccFiles.add(fp.path);
      }

      const candidates = comp
        .map((uid) => ({ uid, unit: units.get(uid)! }))
        .filter(({ uid, unit }) => {
          if (!unit || unit.files.length !== 1 || unit.deleted_files.length > 0) return false;
          if ((unit.file_parts?.length ?? 0) > 0) return false;
          if (unit.source_lines < minSplitLines) return false;
          const baseId = uid.endsWith(':strict') ? uid.slice(0, -':strict'.length) : uid;
          if (!baseId.startsWith('file:') && memberIdsWithExplicitDeps.has(baseId)) return false;
          return !attemptedFiles.has(unit.files[0]!);
        })
        .sort((a, b) => b.unit.source_lines - a.unit.source_lines || a.unit.files[0]!.localeCompare(b.unit.files[0]!));

      for (const { uid, unit } of candidates) {
        const filePath = unit.files[0]!;
        attemptedFiles.add(filePath);
        const entry = entryByPath.get(filePath);
        if (!entry) continue;
        const otherSccFiles = new Set([...sccFiles].filter((f) => f !== filePath));
        const otherSccLines = compLines - unit.source_lines;
        const changedSyms = changedExportsByFile.get(filePath);
        let fileHasRequiredEdgeToScc = false;
        if (changedSyms) {
          for (const info of changedSyms.values()) {
            if (info.change === 'modified' && info.addedRequiredMembers.size > 0) {
              fileHasRequiredEdgeToScc = true;
              break;
            }
          }
        }
        const directOut = opts.fileHardEdges?.get(filePath);
        const indirectSccFiles = new Set<string>();
        if (directOut) {
          for (const target of directOut) {
            if (otherSccFiles.has(target)) indirectSccFiles.add(target);
          }
        }
        const split = trySplitSingleFile({
          repoRoot,
          entry,
          otherSccFiles,
          indirectSccFiles,
          otherSccLines,
          cap,
          lineMode,
          treePaths,
          crateRoots,
          changedExportsByFile,
          newFiles,
          fileHasRequiredEdgeToScc,
        });
        if (!split) continue;
        applyFileSplitToGraph({ origUnitId: uid, origUnit: unit, split, units, hardEdges, softEdges, fileToUnitId });
        ordered = orderUnitsWithSoftEdgeBreaking(units, hardEdges, softEdges, cap);
        splitAny = true;
        break;
      }
      if (splitAny) break;
    }
    if (!splitAny) break;
  }
  return ordered;
}
