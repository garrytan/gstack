/**
 * Atom model and exact dependency graph projection for `edges_cmd` planning.
 * Cuts modified files safely into regions/statements when needed to break oversized cycles,
 * keeps newly added files whole unless one alone exceeds the cap, and projects exact
 * line-level edges from `edges_cmd` onto whichever granularity each file currently sits at.
 */
import { runGit, runGitBuffer } from './git';
import { buildSideLayout, cutChunks, enclosingBlockSpan, indentUnit, nameTokens, scrubNoise, textLineCount, textSymbols, type ChunkSpan, type SideLayout } from './text-cut';
import { PortError, type GitDiffEntry, type LineCountMode, type PortEdgeEndpoint, type PortEdgeRecord } from './types';
import { renderHunkFile, type HunkFile } from './verify-hunks';
import type { PathLineInfo } from './verify-items';

const MAX_SPLIT_BYTES = 2_000_000;
const GENERIC_STEMS = new Set(['index', 'mod', 'lib', 'main', '__init__']);

interface ChunkSymbols {
  defs: Set<string>;
  locals: Set<string>;
  oldDefs: Set<string>;
  oldLocals: Set<string>;
  signatures: Set<string>;
  implMembers: Set<string>;
  tokens: Set<string>;
}

/** One changed path and, when it is cuttable counted text, its safe chunks and exact line spans. */
export interface AtomFile {
  path: string;
  entry: GitDiffEntry;
  info: PathLineInfo;
  hf: HunkFile | null;
  regionOf: number[];
  glued: boolean[];
  scopeOf: string[];
  spans: ChunkSpan[];
  baseNames: Set<string>;
  headNames: Set<string>;
  words: Set<string>;
  key: string;
  unit: number;
  rank: number;
  syms: Array<ChunkSymbols | undefined>;
}

/** Movable unit in the bottom-up planner: a whole file, a delete, a region, or a statement chunk. */
export interface Atom {
  id: number;
  file: AtomFile;
  kind: 'chunks' | 'file' | 'delete';
  chunks: number[];
  /** 0 = whole file, 1 = one region, 2 = one statement-sized piece. */
  level: 0 | 1 | 2;
  lines: number;
  defs: Set<string>;
  locals: Set<string>;
  oldDefs: Set<string>;
  oldLocals: Set<string>;
  signatures?: Set<string>;
  implMembers?: Set<string>;
  scopes?: Set<string>;
  /** Extra order learned from plan hints or failed verify runs (target -> reason/symbol). */
  needs: Map<Atom, string>;
  blockedUntil: number;
  blocks: number;
}

function readBlobs(repoDir: string, oids: readonly string[]): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const unique = [...new Set(oids)].filter((o) => !/^0+$/.test(o));
  const small: string[] = [];
  for (let i = 0; i < unique.length; i += 500) {
    const chk = runGit(repoDir, ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], {
      timeout: 120_000,
      input: unique.slice(i, i + 500).join('\n') + '\n',
    });
    if (!chk.ok) {
      throw new PortError('PORT_ADAPTER_FAILED', 'failed to inspect git blob sizes: ' + chk.stderr.trim().slice(0, 300));
    }
    for (const line of chk.stdout.split(/\r?\n/)) {
      if (!line) continue;
      const [oid, type, sizeStr] = line.split(' ');
      if (type !== 'blob' || sizeStr === undefined) continue;
      const size = Number.parseInt(sizeStr, 10);
      if (Number.isFinite(size) && size <= MAX_SPLIT_BYTES) small.push(oid!);
    }
  }
  for (let i = 0; i < small.length; i += 100) {
    const res = runGitBuffer(repoDir, ['cat-file', '--batch'], {
      timeout: 300_000,
      input: small.slice(i, i + 100).join('\n') + '\n',
      maxBuffer: 512 * 1024 * 1024,
    });
    const buf = res.stdoutBuf;
    if (!res.ok || !buf) {
      throw new PortError('PORT_ADAPTER_FAILED', 'failed to read git blobs: ' + res.stderr.trim().slice(0, 300));
    }
    let at = 0;
    while (at < buf.length) {
      const eol = buf.indexOf(10, at);
      if (eol < 0) break;
      const [oid, type, size] = buf.subarray(at, eol).toString('utf8').split(' ');
      if (type === 'missing' || size === undefined) {
        at = eol + 1;
        continue;
      }
      const n = Number.parseInt(size, 10);
      if (type === 'blob') out.set(oid!, buf.subarray(eol + 1, eol + 1 + n));
      at = eol + 1 + n + 1;
    }
  }
  return out;
}

function asText(buf: Buffer | undefined): string | null {
  if (!buf || buf.length > MAX_SPLIT_BYTES || buf.includes(0)) return null;
  const text = buf.toString('utf8');
  return Buffer.from(text, 'utf8').equals(buf) ? text : null;
}

function moduleKey(filePath: string): string {
  const parts = filePath.split('/');
  const stem = parts.pop()!.replace(/\.[^.]+$/, '').replace(/\.(?:d|test|spec)$/, '');
  return GENERIC_STEMS.has(stem) && parts.length > 0 ? parts[parts.length - 1]! : stem;
}

function pathWords(text: string): Set<string> {
  return new Set(text.match(/[A-Za-z0-9_-]{3,}/g) ?? []);
}

function isRegular(mode: string): boolean {
  return mode === '100644' || mode === '100755';
}

/** Loads changed paths between two trees; cuttable counted text files are decomposed into safe chunks. */
export function loadAtomFiles(
  repoDir: string,
  entries: readonly GitDiffEntry[],
  infoOf: (entry: GitDiffEntry) => PathLineInfo,
  rankOf: (filePath: string) => number,
  lineMode: LineCountMode,
): AtomFile[] {
  const cuttable = (e: GitDiffEntry): boolean =>
    (e.status === 'M' || e.status === 'A') &&
    !e.binary &&
    !e.symlink &&
    !e.path.includes('\n') &&
    !e.path.includes('\r') &&
    isRegular(e.newMode) &&
    (e.status === 'A' || isRegular(e.oldMode));
  const blobs = readBlobs(
    repoDir,
    entries
      .filter((e) => e.status !== 'D' && !e.binary && !e.symlink && isRegular(e.newMode))
      .flatMap((e) => (cuttable(e) ? [e.oldOid, e.newOid] : [e.newOid])),
  );
  return entries.map((entry) => {
    const info = infoOf(entry);
    const toText = entry.status === 'D' ? null : asText(blobs.get(entry.newOid));
    const fromText = entry.status === 'A' ? '' : cuttable(entry) ? asText(blobs.get(entry.oldOid)) : null;
    const file: AtomFile = {
      path: entry.path,
      entry,
      info,
      hf: null,
      regionOf: [],
      glued: [],
      scopeOf: [],
      spans: [],
      baseNames: new Set(),
      headNames: new Set(),
      words: toText === null ? new Set() : pathWords(toText),
      key: moduleKey(entry.path),
      unit: toText === null ? 4 : indentUnit(toText),
      rank: rankOf(entry.path),
      syms: [],
    };
    if (!info.counted || !cuttable(entry) || toText === null || fromText === null) return file;
    const cut = cutChunks(fromText, toText, lineMode);
    if (cut.hunks.length === 0) return file;
    const hf: HunkFile = {
      path: entry.path,
      oldMode: entry.oldMode,
      newMode: entry.newMode,
      oidLength: entry.newOid.length,
      segs: cut.segs,
      hunks: cut.hunks,
      landed: new Set(),
    };
    const render = (all: boolean): string => hf.segs.map((s) => ('same' in s ? s.same : all ? s.hunk.newText : s.hunk.oldText)).join('');
    if (render(false) !== fromText || render(true) !== toText) return file;
    file.hf = hf;
    file.regionOf = cut.regionOf;
    file.glued = cut.glued;
    file.scopeOf = cut.scopeOf;
    file.spans = cut.spans;
    file.baseNames = nameTokens(scrubNoise(fromText));
    file.headNames = nameTokens(scrubNoise(toText));
    return file;
  });
}

export function chunkSymbols(file: AtomFile, id: number): ChunkSymbols {
  const cached = file.syms[id];
  if (cached) return cached;
  const h = file.hf!.hunks[id]!;
  const neu = textSymbols(h.newText, file.unit);
  const old = textSymbols(h.oldText, file.unit);
  const implMembers = new Set<string>();
  for (const m of neu.member) if (!neu.signature.has(m)) implMembers.add(m);
  const made: ChunkSymbols = {
    defs: new Set([...neu.top, ...neu.member]),
    locals: new Set([...neu.local, ...neu.imports]),
    oldDefs: new Set([...old.top, ...old.member]),
    oldLocals: new Set([...old.local, ...old.imports]),
    signatures: neu.signature,
    implMembers,
    tokens: nameTokens(scrubNoise(h.oldText + '\n' + h.newText)),
  };
  file.syms[id] = made;
  return made;
}

let nextAtomId = 1;

function makeAtom(file: AtomFile, kind: Atom['kind'], chunks: number[], level: Atom['level']): Atom {
  const atom: Atom = {
    id: nextAtomId++,
    file,
    kind,
    chunks,
    level,
    lines: kind === 'chunks' ? chunks.reduce((sum, id) => sum + file.hf!.hunks[id]!.lines, 0) : file.info.lines,
    defs: new Set(),
    locals: new Set(),
    oldDefs: new Set(),
    oldLocals: new Set(),
    signatures: new Set(),
    implMembers: new Set(),
    scopes: new Set(),
    needs: new Map(),
    blockedUntil: 0,
    blocks: 0,
  };
  if (kind === 'chunks') {
    for (const id of chunks) {
      const s = chunkSymbols(file, id);
      for (const n of s.defs) atom.defs.add(n);
      for (const n of s.locals) atom.locals.add(n);
      for (const n of s.oldDefs) atom.oldDefs.add(n);
      for (const n of s.oldLocals) atom.oldLocals.add(n);
      for (const n of s.signatures) atom.signatures!.add(n);
      for (const n of s.implMembers) atom.implMembers!.add(n);
      const scope = file.scopeOf[id];
      if (scope) atom.scopes!.add(scope);
    }
  }
  return atom;
}

function byRegion(file: AtomFile, chunks: readonly number[]): number[][] {
  const groups = new Map<number, number[]>();
  for (const id of chunks) groups.set(file.regionOf[id]!, [...(groups.get(file.regionOf[id]!) ?? []), id]);
  return [...groups.values()];
}

/**
 * Starts every file whole (level 0) when it fits the cap, preserving clean whole-file slices for
 * files outside oversized cycles. Newly added files always start whole and are only cut when one
 * alone exceeds the cap (whole-new-file rule).
 */
export function initialAtoms(files: readonly AtomFile[], cap: number): Atom[] {
  const out: Atom[] = [];
  for (const file of files) {
    if (!file.hf) {
      out.push(makeAtom(file, file.entry.status === 'D' ? 'delete' : 'file', [], 0));
      continue;
    }
    const pending = file.hf.hunks.map((h) => h.id).filter((id) => !file.hf!.landed.has(id));
    if (file.entry.status === 'A' || file.info.lines <= cap) {
      out.push(makeAtom(file, 'chunks', pending, 0));
    } else {
      const regions = byRegion(file, pending);
      if (regions.length > 1) for (const ids of regions) out.push(makeAtom(file, 'chunks', ids, 1));
      else out.push(makeAtom(file, 'chunks', pending, 0));
    }
  }
  return out;
}

function statementPieces(file: AtomFile, chunks: readonly number[]): number[][] {
  const pieces: number[][] = [];
  let prev: number | null = null;
  const pureAt = (id: number): boolean => file.hf!.hunks[id]!.oldText === '' || file.hf!.hunks[id]!.newText === '';
  for (const id of [...chunks].sort((x, y) => x - y)) {
    const cut = prev !== null && pureAt(id) && pureAt(prev) && !file.glued[id];
    if (prev === null || cut) pieces.push([id]);
    else pieces[pieces.length - 1]!.push(id);
    prev = id;
  }
  return pieces;
}

/** Whole-new-file rule: a newly added file is never split unless that single file exceeds the cap. */
export function mayCut(atom: Atom, cap: number): boolean {
  return atom.file.entry.status !== 'A' || atom.lines > cap;
}

/** Cuts an atom one level finer (whole file -> regions -> statements), or null when unsplittable. */
export function refineAtom(atom: Atom): Atom[] | null {
  if (atom.kind !== 'chunks' || atom.chunks.length < 2 || atom.level === 2) return null;
  const regions = atom.level === 0 ? byRegion(atom.file, atom.chunks) : [];
  const pieces = regions.length > 1 ? regions : statementPieces(atom.file, atom.chunks);
  if (pieces.length < 2) return null;
  const nextLevel: 1 | 2 = regions.length > 1 ? 1 : 2;
  const parts = pieces.map((ids) => makeAtom(atom.file, 'chunks', ids, nextLevel));
  for (const part of parts) {
    part.blocks = atom.blocks;
    part.blockedUntil = atom.blockedUntil;
  }
  return parts;
}

export function atomCarries(atom: Atom, name: string): boolean {
  return atom.defs.has(name) || atom.locals.has(name) || atom.oldDefs.has(name) || atom.oldLocals.has(name);
}

/** Replaces refined atoms in the pool and re-points recorded `needs` edges to the pieces carrying the symbol. */
export function applyRefinement(pool: readonly Atom[], cut: ReadonlyMap<Atom, Atom[]>): Atom[] {
  for (const [parent, kids] of cut) {
    for (const [need, name] of parent.needs) {
      const holders = name === '' ? [] : kids.filter((k) => atomCarries(k, name));
      for (const kid of holders.length > 0 ? holders : kids) kid.needs.set(need, name);
    }
  }
  const next = pool.flatMap((a) => cut.get(a) ?? [a]);
  for (const a of next) {
    for (const [need, name] of [...a.needs]) {
      const kids = cut.get(need);
      if (!kids) continue;
      a.needs.delete(need);
      const declaring = name === '' ? [] : kids.filter((k) => k.defs.has(name) || k.locals.has(name));
      const holders = declaring.length > 0 || name === '' ? declaring : kids.filter((k) => atomCarries(k, name));
      for (const kid of holders.length > 0 ? holders : kids) if (kid !== a) a.needs.set(kid, name);
    }
  }
  return next;
}

export function definitionIndex(atoms: readonly Atom[]): Map<string, Atom[]> {
  const index = new Map<string, Atom[]>();
  for (const a of atoms) {
    for (const n of a.defs) if (!a.file.baseNames.has(n)) index.set(n, [...(index.get(n) ?? []), a]);
  }
  return index;
}

export function mentions(from: AtomFile, to: AtomFile): boolean {
  return from !== to && from.words.has(to.key);
}

interface ChunkPos {
  id: number;
  atom: Atom | null;
  landed: boolean;
  oldStart: number;
  oldEnd: number;
  oldAnchor: number;
  newStart: number;
  newEnd: number;
  newAnchor: number;
}

interface LineIndex {
  trunk: Map<number, Atom[]>;
  base: Map<number, Atom[]>;
  landedTrunk: Set<number>;
  landedBase: Set<number>;
  chunks: ChunkPos[];
  maxTrunk: number;
  maxBase: number;
  maxLandedTrunk: number;
  maxLandedBase: number;
  trunkLayout?: SideLayout;
  baseLayout?: SideLayout;
  blockCache?: Map<string, Atom[]>;
}

function computeChunkPositions(file: AtomFile, ownerMap: ReadonlyMap<number, Atom>): ChunkPos[] {
  const out: ChunkPos[] = [];
  let oldPos = 0;
  let newPos = 0;
  for (const seg of file.hf!.segs) {
    if ('same' in seg) {
      const n = textLineCount(seg.same);
      oldPos += n;
      newPos += n;
      continue;
    }
    const id = seg.hunk.id;
    const oldLen = textLineCount(seg.hunk.oldText);
    const newLen = textLineCount(seg.hunk.newText);
    out.push({
      id,
      atom: ownerMap.get(id) ?? null,
      landed: file.hf!.landed.has(id),
      oldStart: oldLen > 0 ? oldPos + 1 : 0,
      oldEnd: oldLen > 0 ? oldPos + oldLen : 0,
      oldAnchor: oldPos,
      newStart: newLen > 0 ? newPos + 1 : 0,
      newEnd: newLen > 0 ? newPos + newLen : 0,
      newAnchor: newPos,
    });
    oldPos += oldLen;
    newPos += newLen;
  }
  return out;
}

function buildLineIndex(file: AtomFile, ownerMap: ReadonlyMap<number, Atom>): LineIndex {
  const trunk = new Map<number, Atom[]>();
  const base = new Map<number, Atom[]>();
  const landedTrunk = new Set<number>();
  const landedBase = new Set<number>();
  let maxTrunk = 0;
  let maxBase = 0;
  let maxLandedTrunk = 0;
  let maxLandedBase = 0;
  const add = (map: Map<number, Atom[]>, line: number, atom: Atom): void => {
    const arr = map.get(line);
    if (!arr) map.set(line, [atom]);
    else if (arr[arr.length - 1] !== atom && !arr.includes(atom)) arr.push(atom);
  };
  const chunks = computeChunkPositions(file, ownerMap);
  for (const cp of chunks) {
    if (cp.atom) {
      if (cp.newStart > 0) {
        if (cp.newEnd > maxTrunk) maxTrunk = cp.newEnd;
        for (let ln = cp.newStart; ln <= cp.newEnd; ln += 1) add(trunk, ln, cp.atom);
      }
      if (cp.oldStart > 0) {
        if (cp.oldEnd > maxBase) maxBase = cp.oldEnd;
        for (let ln = cp.oldStart; ln <= cp.oldEnd; ln += 1) add(base, ln, cp.atom);
      }
    } else if (cp.landed) {
      if (cp.newStart > 0) {
        if (cp.newEnd > maxLandedTrunk) maxLandedTrunk = cp.newEnd;
        for (let ln = cp.newStart; ln <= cp.newEnd; ln += 1) landedTrunk.add(ln);
      }
      if (cp.oldStart > 0) {
        if (cp.oldEnd > maxLandedBase) maxLandedBase = cp.oldEnd;
        for (let ln = cp.oldStart; ln <= cp.oldEnd; ln += 1) landedBase.add(ln);
      }
    }
  }
  return { trunk, base, landedTrunk, landedBase, chunks, maxTrunk, maxBase, maxLandedTrunk, maxLandedBase };
}

function sideLayoutOf(file: AtomFile, idx: LineIndex, side: 'trunk' | 'base'): SideLayout {
  if (side === 'trunk') {
    idx.trunkLayout ??= buildSideLayout(renderHunkFile(file.hf!, new Set(file.hf!.hunks.map((h) => h.id))));
    return idx.trunkLayout;
  }
  idx.baseLayout ??= buildSideLayout(renderHunkFile(file.hf!, new Set()));
  return idx.baseLayout;
}

function rangeHitsDirect(
  map: ReadonlyMap<number, Atom[]>,
  maxLine: number,
  landed: ReadonlySet<number>,
  maxLanded: number,
  lo: number,
  rawHi: number,
): { unlanded: Atom[]; sawLanded: boolean } {
  const hit = new Set<Atom>();
  if (lo <= maxLine && map.size > 0) {
    const hi = Math.min(rawHi, maxLine);
    if (hi - lo <= map.size) {
      for (let ln = lo; ln <= hi; ln += 1) for (const a of map.get(ln) ?? []) hit.add(a);
    } else {
      for (const [ln, list] of map) if (ln >= lo && ln <= hi) for (const a of list) hit.add(a);
    }
  }
  if (hit.size > 0) return { unlanded: [...hit], sawLanded: false };
  if (lo <= maxLanded && landed.size > 0) {
    const hi = Math.min(rawHi, maxLanded);
    if (hi - lo <= landed.size) {
      for (let ln = lo; ln <= hi; ln += 1) if (landed.has(ln)) return { unlanded: [], sawLanded: true };
    } else {
      for (const ln of landed) if (ln >= lo && ln <= hi) return { unlanded: [], sawLanded: true };
    }
  }
  return { unlanded: [], sawLanded: false };
}

function chunksInBlock(chunks: readonly ChunkPos[], side: 'trunk' | 'base', bLo: number, bHi: number): { unlanded: Atom[]; sawLanded: boolean } {
  const hit = new Set<Atom>();
  let sawLanded = false;
  for (const cp of chunks) {
    const start = side === 'trunk' ? cp.newStart : cp.oldStart;
    const end = side === 'trunk' ? cp.newEnd : cp.oldEnd;
    const anchor = side === 'trunk' ? cp.newAnchor : cp.oldAnchor;
    if (!(start > 0 ? end >= bLo && start <= bHi : anchor >= bLo && anchor < bHi)) continue;
    if (cp.atom) hit.add(cp.atom);
    else if (cp.landed) sawLanded = true;
  }
  return { unlanded: [...hit], sawLanded };
}

function resolveEndpointAtoms(
  ep: PortEdgeEndpoint,
  defaultSide: 'trunk' | 'base',
  byPath: ReadonlyMap<string, Atom[]>,
  chunkOwner: ReadonlyMap<AtomFile, Map<number, Atom>>,
  lineIndexes: Map<AtomFile, LineIndex>,
): Atom[] {
  const atoms = byPath.get(ep.path);
  if (!atoms || atoms.length === 0) return [];
  const file = atoms[0]!.file;
  const side = ep.side ?? defaultSide;
  if (ep.line !== undefined && side === 'trunk' && file.entry.status === 'D') return [];
  if (ep.line !== undefined && side === 'base' && file.entry.status === 'A') return [];
  if (!file.hf) return atoms;
  if (atoms.length === 1 && atoms[0]!.level === 0) return atoms;

  const ownerMap = chunkOwner.get(file)!;
  const matchMember = (): { unlanded: Atom[]; sawLanded: boolean } => {
    if (!ep.member) return { unlanded: [], sawLanded: false };
    const hit = new Set<Atom>();
    let sawLanded = false;
    for (const h of file.hf!.hunks) {
      const s = chunkSymbols(file, h.id);
      const matches =
        file.scopeOf[h.id] === ep.member ||
        s.defs.has(ep.member) ||
        s.oldDefs.has(ep.member) ||
        s.locals.has(ep.member) ||
        s.tokens.has(ep.member);
      if (!matches) continue;
      const owner = ownerMap.get(h.id);
      if (owner) hit.add(owner);
      else if (file.hf!.landed.has(h.id)) sawLanded = true;
    }
    return { unlanded: [...hit], sawLanded };
  };
  if (ep.line === undefined) {
    const byMember = matchMember();
    if (byMember.unlanded.length > 0) return byMember.unlanded;
    if (byMember.sawLanded) return [];
    return atoms;
  }

  let idx = lineIndexes.get(file);
  if (!idx) {
    idx = buildLineIndex(file, ownerMap);
    lineIndexes.set(file, idx);
  }
  const lo = ep.line;
  const rawHi = ep.end_line ?? ep.line;
  const direct = rangeHitsDirect(
    side === 'trunk' ? idx.trunk : idx.base,
    side === 'trunk' ? idx.maxTrunk : idx.maxBase,
    side === 'trunk' ? idx.landedTrunk : idx.landedBase,
    side === 'trunk' ? idx.maxLandedTrunk : idx.maxLandedBase,
    lo,
    rawHi,
  );
  if (direct.unlanded.length > 0) return direct.unlanded;
  if (direct.sawLanded) return [];

  const byMember = matchMember();
  if (byMember.unlanded.length > 0) return byMember.unlanded;
  if (byMember.sawLanded) return [];

  const cacheKey = side + ':' + lo + ':' + rawHi;
  idx.blockCache ??= new Map();
  const cached = idx.blockCache.get(cacheKey);
  if (cached) return cached;
  const layout = sideLayoutOf(file, idx, side);
  const span = enclosingBlockSpan(layout, lo, Math.min(rawHi, layout.lineCount));
  let resolved: Atom[] = atoms;
  if (span) {
    const byBlock = chunksInBlock(idx.chunks, side, span[0], span[1]);
    if (byBlock.unlanded.length > 0) resolved = byBlock.unlanded;
    else if (byBlock.sawLanded) resolved = [];
  }
  idx.blockCache.set(cacheKey, resolved);
  return resolved;
}

function addIntraFileStructuralEdges(
  pool: readonly Atom[],
  chunkOwner: ReadonlyMap<AtomFile, Map<number, Atom>>,
  link: (from: Atom, to: Atom, exact: boolean) => void,
): void {
  const byFile = new Map<AtomFile, Atom[]>();
  for (const a of pool) if (a.kind === 'chunks') byFile.set(a.file, [...(byFile.get(a.file) ?? []), a]);
  for (const [file, atoms] of byFile) {
    if (atoms.length < 2) continue;
    const ownerMap = chunkOwner.get(file)!;
    for (const [id, atom] of ownerMap) {
      if (file.glued[id] && id > 0) {
        const prev = ownerMap.get(id - 1);
        if (prev && prev !== atom) {
          link(atom, prev, true);
          link(prev, atom, true);
        }
      }
    }
    const oldDefIndex = new Map<string, Atom[]>();
    const oldLocalIndex = new Map<string, Atom[]>();
    for (const a of atoms) {
      for (const n of a.oldDefs) if (file.headNames.has(n)) oldDefIndex.set(n, [...(oldDefIndex.get(n) ?? []), a]);
      for (const n of a.oldLocals) if (file.headNames.has(n)) oldLocalIndex.set(n, [...(oldLocalIndex.get(n) ?? []), a]);
    }
    for (const a of atoms) {
      for (const n of a.defs) {
        if (!file.baseNames.has(n)) continue;
        for (const d of oldDefIndex.get(n) ?? []) {
          if (d !== a && !d.defs.has(n)) {
            link(a, d, true);
            link(d, a, true);
          }
        }
      }
      for (const n of a.locals) {
        if (!file.baseNames.has(n)) continue;
        for (const d of oldLocalIndex.get(n) ?? []) {
          if (d !== a && !d.locals.has(n)) {
            link(a, d, true);
            link(d, a, true);
          }
        }
      }
    }
  }
}

/**
 * Builds the atom dependency graph directly from `edges_cmd`'s exact edges, plus intra-file
 * glued/shift invariants, explicit `atom.needs` (plan hints / learned repairs), and non-counted
 * file mentions (so tests/docs land with or after the counted source files they reference).
 */
export function projectExactEdges(
  pool: readonly Atom[],
  rawEdges: readonly PortEdgeRecord[],
  ignoredOneWayEdges?: ReadonlySet<string>,
): { edges: Map<Atom, Set<Atom>>; exactPairs: Set<string> } {
  const edges = new Map<Atom, Set<Atom>>();
  const exactPairs = new Set<string>();
  const link = (from: Atom, to: Atom, exact: boolean): void => {
    if (from === to) return;
    let set = edges.get(from);
    if (!set) {
      set = new Set();
      edges.set(from, set);
    }
    set.add(to);
    if (exact) exactPairs.add(from.id + ':' + to.id);
  };

  const byPath = new Map<string, Atom[]>();
  const chunkOwner = new Map<AtomFile, Map<number, Atom>>();
  const countedByFile = new Map<AtomFile, Atom[]>();
  for (const a of pool) {
    byPath.set(a.file.path, [...(byPath.get(a.file.path) ?? []), a]);
    if (a.file.entry.oldPath && a.file.entry.oldPath !== a.file.path) {
      byPath.set(a.file.entry.oldPath, [...(byPath.get(a.file.entry.oldPath) ?? []), a]);
    }
    if (a.kind === 'chunks') {
      let map = chunkOwner.get(a.file);
      if (!map) {
        map = new Map();
        chunkOwner.set(a.file, map);
      }
      for (const id of a.chunks) map.set(id, a);
    }
    if (a.file.info.counted) {
      countedByFile.set(a.file, [...(countedByFile.get(a.file) ?? []), a]);
    }
  }

  const lineIndexes = new Map<AtomFile, LineIndex>();
  const sawExactEdgeFrom = new Set<Atom>();
  for (const edge of rawEdges) {
    const defaultSide = edge.side ?? 'trunk';
    const froms = resolveEndpointAtoms(edge.from, defaultSide, byPath, chunkOwner, lineIndexes);
    if (froms.length === 0) continue;
    const tos = resolveEndpointAtoms(edge.to, defaultSide, byPath, chunkOwner, lineIndexes);
    if (tos.length === 0) continue;
    const bi = Boolean(edge.bidirectional) || edge.kind === 'co_land';
    for (const f of froms) {
      for (const t of tos) {
        if (f === t) continue;
        if (!bi && ignoredOneWayEdges && ignoredOneWayEdges.size > 0 && f.file !== t.file && ignoredOneWayEdges.has(f.file.path + '->' + t.file.path)) {
          continue;
        }
        link(f, t, true);
        sawExactEdgeFrom.add(f);
        if (bi) {
          link(t, f, true);
          sawExactEdgeFrom.add(t);
        }
      }
    }
  }

  addIntraFileStructuralEdges(pool, chunkOwner, link);

  const byKey = new Map<string, AtomFile[]>();
  for (const file of countedByFile.keys()) byKey.set(file.key, [...(byKey.get(file.key) ?? []), file]);
  for (const a of pool) {
    if (a.file.info.counted || sawExactEdgeFrom.has(a)) continue;
    for (const word of a.file.words) {
      for (const file of byKey.get(word) ?? []) {
        if (file === a.file) continue;
        for (const dep of countedByFile.get(file)!) link(a, dep, false);
      }
    }
  }

  for (const a of pool) {
    for (const need of a.needs.keys()) link(a, need, false);
  }
  return { edges, exactPairs };
}

/** Tarjan strongly connected components in reverse topological order (dependencies first). */
export function orderedGroups(atoms: readonly Atom[], edges: ReadonlyMap<Atom, ReadonlySet<Atom>>): Atom[][] {
  const live = new Set(atoms);
  const index = new Map<Atom, number>();
  const low = new Map<Atom, number>();
  const onStack = new Set<Atom>();
  const stack: Atom[] = [];
  const out: Atom[][] = [];
  let counter = 0;
  for (const root of atoms) {
    if (index.has(root)) continue;
    const work: Array<{ node: Atom; next: Atom[]; at: number }> = [];
    const open = (node: Atom): void => {
      index.set(node, counter);
      low.set(node, counter);
      counter += 1;
      stack.push(node);
      onStack.add(node);
      work.push({ node, next: [...(edges.get(node) ?? [])].filter((n) => live.has(n)), at: 0 });
    };
    open(root);
    while (work.length > 0) {
      const frame = work[work.length - 1]!;
      if (frame.at < frame.next.length) {
        const to = frame.next[frame.at]!;
        frame.at += 1;
        if (!index.has(to)) open(to);
        else if (onStack.has(to)) low.set(frame.node, Math.min(low.get(frame.node)!, index.get(to)!));
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent) low.set(parent.node, Math.min(low.get(parent.node)!, low.get(frame.node)!));
      if (low.get(frame.node) !== index.get(frame.node)) continue;
      const group: Atom[] = [];
      for (;;) {
        const n = stack.pop()!;
        onStack.delete(n);
        group.push(n);
        if (n === frame.node) break;
      }
      out.push(group);
    }
  }
  return out;
}
