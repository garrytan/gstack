/**
 * Tree materialization, check-slice-identical line counting, slice spec building, and byte-exact
 * replay verification for the bottom-up `edges_cmd` planner.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { assertOwnedPath } from '../safe-report-root';
import {
  countBlobLines,
  decodeGitPathBytes,
  diffNumstatAndRaw,
  encodeGitPathBytes,
  encodeGitPathspecsZ,
  matchesAnyGlob,
  runGit,
  runGitBuffer,
} from './git';
import { classifyDiffEntry } from './plan';
import { buildGitUnifiedPatch, computeGitBlobOid, measureDiffPartLines, parsePatchRanges } from './plan-hunk-parse';
import { buildCutRecipe } from './plan-scc';
import { buildSideLayout, enclosingBlockSpan, textLineCount, type SideLayout } from './text-cut';
import {
  PortError,
  type GitDiffEntry,
  type LineCountMode,
  type LoadedPortConfig,
  type PortPathsConfig,
  type SliceFilePart,
  type SliceSpec,
} from './types';
import type { Atom, AtomFile } from './verify-atoms';
import { renderHunkFile } from './verify-hunks';
import type { PathLineInfo } from './verify-items';

export interface SliceWork {
  atoms: Atom[];
  strict: boolean;
  tree?: string;
  source: number;
  excluded: number;
}

export interface SpecContext {
  cutMode: SliceSpec['cut_mode'];
  mergeBase: string;
  trunkSha: string;
  lineMode: LineCountMode;
  memberLabel?: string;
}

function noHooksFlags(wt: string): readonly string[] {
  return ['-c', 'core.hooksPath=' + path.join(path.dirname(wt), 'no-hooks')];
}

export function gitIn(wt: string, args: string[], input?: string | Buffer): string {
  const res = runGit(wt, [...noHooksFlags(wt), ...args], { timeout: 300_000, input });
  if (!res.ok) {
    throw new PortError(
      'PORT_ADAPTER_FAILED',
      'could not build the slice checkout (git ' + args.slice(0, 3).join(' ') + '): ' + res.stderr.trim().slice(0, 400),
    );
  }
  return res.stdout.trim();
}

export function listWorktreeExtras(wt: string): string[] {
  const res = runGitBuffer(wt, ['ls-files', '--others', '--directory', '-z'], { timeout: 60_000 });
  if (!res.ok || !res.stdoutBuf || res.stdoutBuf.length === 0) return [];
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < res.stdoutBuf.length; i += 1) {
    if (res.stdoutBuf[i] !== 0) continue;
    if (i > start) out.push(decodeGitPathBytes(res.stdoutBuf.subarray(start, i)));
    start = i + 1;
  }
  return out;
}

export function cleanUntrackedPreserving(wt: string, setupKeep: ReadonlySet<string>): void {
  if (setupKeep.size === 0) {
    gitIn(wt, ['clean', '-fdx']);
    return;
  }
  const kept = [...setupKeep];
  for (const rel of listWorktreeExtras(wt)) {
    if (setupKeep.has(rel) || kept.some((k) => k.startsWith(rel))) continue;
    const trimmed = rel.endsWith('/') ? rel.slice(0, -1) : rel;
    if (!trimmed) continue;
    const target = assertOwnedPath(wt, trimmed);
    fs.rmSync(target, { recursive: true, force: true });
  }
}

export function entryInfo(wt: string, entry: GitDiffEntry, loaded: LoadedPortConfig, lineMode: LineCountMode): PathLineInfo {
  const c = classifyDiffEntry(entry, loaded.config.paths, lineMode, (oid) => countBlobLines(wt, oid));
  const strictMemberGlobs = loaded.memberMap.filter((m) => m.strict).flatMap((m) => m.paths);
  const strictByMember =
    strictMemberGlobs.length > 0 &&
    (matchesAnyGlob(entry.path, strictMemberGlobs) || Boolean(entry.oldPath && matchesAnyGlob(entry.oldPath, strictMemberGlobs)));
  const strict = c.strict || strictByMember;
  const strictReasons =
    strictByMember && !c.strictReasons.includes('member_strict') ? [...c.strictReasons, 'member_strict'] : c.strictReasons;
  return {
    counted: c.countedSource,
    lines: c.countedSource ? c.lines : 0,
    excluded: !c.countedSource && c.excluded ? c.lines : 0,
    strict,
    strictReasons,
  };
}

/** Source and excluded lines between two trees, counted identically to `check-slice`. */
export function measureTrees(
  wt: string,
  paths: PortPathsConfig,
  lineMode: LineCountMode,
  fromTree: string,
  toTree: string,
): { source: number; excluded: number } {
  let source = 0;
  let excluded = 0;
  if (fromTree === toTree) return { source, excluded };
  const countLines = (oid: string) => countBlobLines(wt, oid);
  for (const entry of diffNumstatAndRaw(wt, fromTree, toTree, { minimal: true })) {
    const c = classifyDiffEntry(entry, paths, lineMode, countLines);
    if (c.countedSource) source += c.lines;
    else if (c.excluded) excluded += c.lines;
  }
  return { source, excluded };
}

function chunksByFile(atoms: readonly Atom[]): Map<AtomFile, number[]> {
  const out = new Map<AtomFile, number[]>();
  for (const a of atoms) if (a.kind === 'chunks') out.set(a.file, [...(out.get(a.file) ?? []), ...a.chunks]);
  return out;
}

function inBatches(items: readonly string[], run: (batch: string[]) => void): void {
  for (let i = 0; i < items.length; i += 200) run(items.slice(i, i + 200));
}

/** Stacks atoms on `prevTree` in the scratch worktree and returns the resulting git tree OID. */
export function materializeAtoms(
  wt: string,
  trunkSha: string,
  prevTree: string,
  atoms: readonly Atom[],
  setupKeep: ReadonlySet<string> = new Set(),
): string {
  gitIn(wt, ['read-tree', '--reset', '-u', prevTree]);
  cleanUntrackedPreserving(wt, setupKeep);
  const whole: string[] = [];
  const gone: string[] = [];
  for (const a of atoms) {
    if (a.kind === 'delete') gone.push(a.file.path);
    if (a.kind !== 'file') continue;
    whole.push(a.file.path);
    if (a.file.entry.status.startsWith('R') && a.file.entry.oldPath && a.file.entry.oldPath !== a.file.path) {
      gone.push(a.file.entry.oldPath);
    }
  }
  const partial: Array<{ file: AtomFile; text: string }> = [];
  for (const [file, ids] of chunksByFile(atoms)) {
    const next = new Set([...file.hf!.landed, ...ids]);
    if (next.size === file.hf!.hunks.length) whole.push(file.path);
    else partial.push({ file, text: renderHunkFile(file.hf!, next) });
  }
  inBatches(gone, (batch) =>
    gitIn(wt, ['--literal-pathspecs', 'rm', '-q', '-f', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], encodeGitPathspecsZ(batch)),
  );
  inBatches(whole, (batch) =>
    gitIn(wt, ['--literal-pathspecs', 'checkout', trunkSha, '--pathspec-from-file=-', '--pathspec-file-nul'], encodeGitPathspecsZ(batch)),
  );
  if (partial.length > 0) {
    const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-port-blobs-')));
    try {
      partial.forEach((p, i) => fs.writeFileSync(path.join(scratch, String(i)), p.text));
      const oids = gitIn(
        wt,
        ['hash-object', '-w', '--no-filters', '--stdin-paths'],
        partial.map((_, i) => path.join(scratch, String(i))).join('\n') + '\n',
      ).split('\n');
      if (oids.length !== partial.length) {
        throw new PortError('PORT_ADAPTER_FAILED', 'could not store ' + partial.length + ' partly landed file(s)');
      }
      const indexChunks: Buffer[] = [];
      const pathChunks: Buffer[] = [];
      for (let i = 0; i < partial.length; i += 1) {
        const p = partial[i]!;
        const rawPath = encodeGitPathBytes(p.file.path);
        indexChunks.push(Buffer.from(p.file.hf!.newMode + ' ' + oids[i] + '\t'), rawPath, Buffer.from([0]));
        pathChunks.push(rawPath, Buffer.from([0]));
      }
      gitIn(wt, ['update-index', '--add', '-z', '--index-info'], Buffer.concat(indexChunks));
      gitIn(wt, ['checkout-index', '-f', '-z', '--stdin'], Buffer.concat(pathChunks));
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
  return gitIn(wt, ['write-tree']);
}

function partFor(file: AtomFile, prev: ReadonlySet<number>, next: ReadonlySet<number>, lineMode: LineCountMode): SliceFilePart {
  const hf = file.hf!;
  const isNew = file.entry.status === 'A' && prev.size === 0;
  const before = isNew ? '' : renderHunkFile(hf, prev);
  const after = renderHunkFile(hf, next);
  const patch = buildGitUnifiedPatch(
    file.path,
    isNew,
    before,
    after,
    isNew || prev.size > 0 ? { newMode: hf.newMode } : { oldMode: hf.oldMode, newMode: hf.newMode },
  );
  const oid = computeGitBlobOid(after, hf.oidLength);
  return {
    path: file.path,
    part_id: file.path + '#part',
    part_index: 0,
    total_parts: 0,
    lines: measureDiffPartLines(before, after, lineMode),
    members: [],
    ranges: parsePatchRanges(patch),
    patch,
    ...(oid ? { expected_blob_oid: oid } : {}),
    expected_mode: hf.newMode,
  };
}

function numberParts(specs: readonly SliceSpec[]): void {
  const chains = new Map<string, SliceFilePart[]>();
  for (const spec of specs) {
    for (const part of spec.file_parts ?? []) chains.set(part.path, [...(chains.get(part.path) ?? []), part]);
  }
  for (const [filePath, chain] of chains) {
    chain.forEach((part, k) => {
      part.part_index = k + 1;
      part.total_parts = chain.length;
      part.part_id = filePath + (k === chain.length - 1 ? '#part-final' : '#part-' + String(k + 1));
    });
  }
}

/** Converts planner slices after `prior` verified slices into standard `SliceSpec[]` entries. */
export function buildSpecs(prior: readonly SliceSpec[], slices: readonly SliceWork[], ctx: SpecContext): SliceSpec[] {
  const state = new Map<AtomFile, Set<number>>();
  const priorPartPaths = new Set<string>(prior.flatMap((s) => (s.file_parts ?? []).map((p) => p.path)));
  const idOf = (i: number): string => 'slice-' + String(i + 1).padStart(2, '0');
  const out: SliceSpec[] = prior.map((spec) => ({
    ...spec,
    ...(spec.file_parts ? { file_parts: spec.file_parts.map((p) => ({ ...p })) } : {}),
  }));
  for (const work of slices) {
    const files: string[] = [];
    const deleted: string[] = [];
    const parts: SliceFilePart[] = [];
    for (const a of work.atoms) {
      if (a.kind === 'delete') deleted.push(a.file.path);
      if (a.kind !== 'file') continue;
      files.push(a.file.path);
      if (a.file.entry.status.startsWith('R') && a.file.entry.oldPath && a.file.entry.oldPath !== a.file.path) {
        deleted.push(a.file.entry.oldPath);
      }
    }
    for (const [file, ids] of chunksByFile(work.atoms)) {
      const prev = state.get(file) ?? new Set<number>();
      const next = new Set([...prev, ...ids]);
      state.set(file, next);
      if (prev.size === 0 && next.size === file.hf!.hunks.length && !priorPartPaths.has(file.path)) files.push(file.path);
      else parts.push(partFor(file, prev, next, ctx.lineMode));
    }
    const i = out.length;
    const strictAtoms = work.atoms.filter((a) => a.file.info.strict);
    files.sort();
    deleted.sort();
    parts.sort((a, b) => a.path.localeCompare(b.path));
    out.push({
      index: i + 1,
      id: idOf(i),
      members: [ctx.memberLabel ?? 'verify:edges'],
      files,
      ...(parts.length > 0 ? { file_parts: parts } : {}),
      deleted_files: deleted,
      source_lines: work.source,
      excluded_lines: work.excluded,
      strict: strictAtoms.length > 0,
      strict_reasons: [...new Set(strictAtoms.flatMap((a) => a.file.info.strictReasons))].sort(),
      depends_on_slices: i > 0 ? [idOf(i - 1)] : [],
      parity_files: [],
      cut_mode: ctx.cutMode,
      cut_commands: [],
      verification: work.tree ? 'verified' : 'unverified',
      ...(work.tree ? { verified_tree: work.tree } : {}),
    });
  }
  numberParts(out);
  for (let idx = 0; idx < out.length; idx += 1) {
    const spec = out[idx]!;
    if (idx >= prior.length || (spec.file_parts && spec.file_parts.length > 0)) {
      spec.cut_commands = buildCutRecipe(ctx.cutMode, ctx.mergeBase, ctx.trunkSha, spec.files, spec.deleted_files, spec.file_parts, spec.id);
    }
  }
  return out;
}

/**
 * Rebuilds every verified slice from its written `files`/`deleted_files`/`file_parts` alone and
 * checks each reproduces its `verified_tree` (and stays within `cap` when provided).
 */
export function replayVerified(
  wt: string,
  trunkSha: string,
  startTree: string,
  specs: readonly SliceSpec[],
  checkCap?: { paths: PortPathsConfig; lineMode: LineCountMode; cap: number },
): { tree: string; count: number } {
  let tree = startTree;
  let count = 0;
  for (const spec of specs) {
    if (spec.verification !== 'verified' || !spec.verified_tree) break;
    gitIn(wt, ['read-tree', '--reset', '-u', tree]);
    inBatches(spec.deleted_files, (batch) =>
      gitIn(wt, ['--literal-pathspecs', 'rm', '-q', '-f', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], encodeGitPathspecsZ(batch)),
    );
    inBatches(spec.files, (batch) =>
      gitIn(wt, ['--literal-pathspecs', 'checkout', trunkSha, '--pathspec-from-file=-', '--pathspec-file-nul'], encodeGitPathspecsZ(batch)),
    );
    for (const part of [...(spec.file_parts ?? [])].sort((a, b) => a.path.localeCompare(b.path) || a.part_index - b.part_index)) {
      const res = runGit(wt, [...noHooksFlags(wt), 'apply', '--index', '--whitespace=nowarn', '-'], { timeout: 60_000, input: part.patch });
      if (!res.ok) {
        throw new PortError(
          'PORT_ADAPTER_FAILED',
          spec.id + ': file part ' + part.part_id + ' does not apply on the slices before it: ' + res.stderr.trim().slice(0, 300),
        );
      }
    }
    const made = gitIn(wt, ['write-tree']);
    if (made !== spec.verified_tree) {
      throw new PortError(
        'PORT_ADAPTER_FAILED',
        spec.id + ' as written builds tree ' + made.slice(0, 12) + ', not the verified tree ' + spec.verified_tree.slice(0, 12) + '; the plan file does not match what was verified',
      );
    }
    if (checkCap) {
      const measured = measureTrees(wt, checkCap.paths, checkCap.lineMode, tree, made);
      if (measured.source > checkCap.cap) break;
    }
    tree = made;
    count += 1;
  }
  return { tree, count };
}

const NEAR_LINES = 60;

/** Locates a 1-based line in the candidate worktree: inside a candidate chunk, pending chunk, or unchanged text. */
export function locate(
  file: AtomFile,
  line: number,
  cand: ReadonlySet<Atom>,
  atomOf: ReadonlyMap<unknown, Atom>,
): { atom: Atom; inCandidate: boolean } | null {
  if (!file.hf) {
    const atom = atomOf.get(file);
    return atom ? { atom, inCandidate: cand.has(atom) } : null;
  }
  let pos = 0;
  for (const seg of file.hf.segs) {
    if ('same' in seg) {
      pos += textLineCount(seg.same);
      continue;
    }
    const atom = atomOf.get(seg.hunk);
    const applied = file.hf.landed.has(seg.hunk.id) || (atom !== undefined && cand.has(atom));
    const n = textLineCount(applied ? seg.hunk.newText : seg.hunk.oldText);
    if (line > pos && line <= pos + n) return atom ? { atom, inCandidate: cand.has(atom) } : null;
    pos += n;
  }
  return null;
}

export function nearest(
  file: AtomFile,
  line: number,
  cand: ReadonlySet<Atom>,
  atomOf: ReadonlyMap<unknown, Atom>,
): { ours: Atom | null; pending: Atom | null } {
  let ours: { atom: Atom; gap: number } | null = null;
  let pending: { atom: Atom; gap: number } | null = null;
  let pos = 0;
  for (const seg of file.hf?.segs ?? []) {
    if ('same' in seg) {
      pos += textLineCount(seg.same);
      continue;
    }
    const atom = atomOf.get(seg.hunk);
    const applied = file.hf!.landed.has(seg.hunk.id) || (atom !== undefined && cand.has(atom));
    const n = textLineCount(applied ? seg.hunk.newText : seg.hunk.oldText);
    const gap = line <= pos ? pos + 1 - line : line > pos + n ? line - (pos + n) : 0;
    pos += n;
    if (!atom || gap > NEAR_LINES) continue;
    if (cand.has(atom)) {
      if (!ours || gap < ours.gap) ours = { atom, gap };
    } else if (!pending || gap < pending.gap) {
      pending = { atom, gap };
    }
  }
  return { ours: ours?.atom ?? null, pending: pending?.atom ?? null };
}

/** Finds pending atoms of `file` whose current base/partially-landed declaration block owns `line` (1-based). */
export function pendingAtomsInBlock(
  file: AtomFile,
  line: number,
  pending: readonly Atom[],
  layoutCache: Map<AtomFile, SideLayout | null>,
): Atom[] {
  if (!file.hf || line < 1 || pending.length === 0) return [];
  let layout = layoutCache.get(file);
  if (layout === undefined) {
    layout = buildSideLayout(renderHunkFile(file.hf, file.hf.landed));
    layoutCache.set(file, layout);
  }
  if (!layout) return [];
  const span = enclosingBlockSpan(layout, line, line);
  if (!span) return [];
  const ownerMap = new Map<number, Atom>();
  for (const a of pending) if (a.kind === 'chunks') for (const id of a.chunks) ownerMap.set(id, a);
  const hit = new Set<Atom>();
  let pos = 0;
  for (const seg of file.hf.segs) {
    if ('same' in seg) {
      pos += textLineCount(seg.same);
      continue;
    }
    const id = seg.hunk.id;
    const n = textLineCount(file.hf.landed.has(id) ? seg.hunk.newText : seg.hunk.oldText);
    const atom = ownerMap.get(id);
    if (atom && (n > 0 ? pos + n >= span[0] && pos + 1 <= span[1] : pos >= span[0] && pos < span[1])) hit.add(atom);
    pos += n;
  }
  return [...hit];
}
