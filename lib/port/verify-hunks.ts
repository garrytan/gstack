import { diffLines } from 'diff';
import { runGit } from './git';
import { buildGitUnifiedPatch, computeGitBlobOid, measureDiffPartLines, parsePatchRanges } from './plan-hunk-parse';
import { lineStates, type LineStates } from './text-cut';
import type { LineCountMode, SliceFilePart } from './types';

/** One changed region of a file: the text it replaces and the text it brings. */
export interface Hunk {
  id: number;
  oldText: string;
  newText: string;
  lines: number;
  tokens?: Set<string>;
}

type Seg = { same: string } | { hunk: Hunk };

/** A file whose remaining change is landed region by region, in whatever order verification allows. */
export interface HunkFile {
  path: string;
  oldMode: string;
  newMode: string;
  oidLength: number;
  segs: Seg[];
  hunks: Hunk[];
  landed: Set<number>;
}

const MAX_SPLIT_BYTES = 2_000_000;
const JOIN_GAP_LINES = 3;
const CODE_IDENT_RE = /[A-Za-z_$][A-Za-z0-9_$]{4,}/g;

function lineCount(text: string): number {
  if (text === '') return 0;
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

/** Identifier-shaped words that look like code names (camelCase, snake_case, or with a digit), not prose. */
export function codeIdentifiers(text: string): string[] {
  return (text.match(CODE_IDENT_RE) ?? []).filter((t) => /[a-z][A-Z]|_|\d/.test(t));
}

export function hunkTokens(h: Hunk): Set<string> {
  h.tokens ??= new Set(codeIdentifiers(h.oldText + '\n' + h.newText));
  return h.tokens;
}

/**
 * Cuts a change into regions; regions separated by three unchanged lines or fewer stay together,
 * and cuts are never made inside a comment, string literal, or unbalanced bracket span.
 */
export function splitIntoHunks(fromText: string, toText: string, lineMode: LineCountMode): { segs: Seg[]; hunks: Hunk[] } {
  const segs: Seg[] = [];
  const hunks: Hunk[] = [];
  const before = lineStates(fromText);
  const after = lineStates(toText);
  const neutral = (st: LineStates, at: number, len: number): boolean =>
    !st.sound || (st.code[at] !== false && st.code[at + len] !== false && (st.depth[at] ?? 0) === (st.depth[at + len] ?? 0));
  let cur: { old: string; neu: string; oldAt: number; neuAt: number } | null = null;
  let oldAt = 0;
  let neuAt = 0;
  const flush = (): void => {
    if (!cur) return;
    const h: Hunk = { id: hunks.length, oldText: cur.old, newText: cur.neu, lines: measureDiffPartLines(cur.old, cur.neu, lineMode) };
    hunks.push(h);
    segs.push({ hunk: h });
    cur = null;
  };
  const chunks = diffLines(fromText, toText);
  chunks.forEach((ch, i) => {
    const n = lineCount(ch.value);
    if (ch.added || ch.removed) {
      cur ??= { old: '', neu: '', oldAt, neuAt };
      if (ch.added) {
        cur.neu += ch.value;
        neuAt += n;
      } else {
        cur.old += ch.value;
        oldAt += n;
      }
      return;
    }
    const boundarySafe =
      cur === null ||
      ((before.code[oldAt] !== false && after.code[neuAt] !== false) &&
        (!before.sound || !after.sound || (before.depth[oldAt] ?? 0) === (after.depth[neuAt] ?? 0)) &&
        neutral(before, cur.oldAt, lineCount(cur.old)) &&
        neutral(after, cur.neuAt, lineCount(cur.neu)));
    if (cur && i < chunks.length - 1 && (n <= JOIN_GAP_LINES || !boundarySafe)) {
      cur.old += ch.value;
      cur.neu += ch.value;
      oldAt += n;
      neuAt += n;
      return;
    }
    flush();
    oldAt += n;
    neuAt += n;
    segs.push({ same: ch.value });
  });
  flush();
  return { segs, hunks };
}

export function renderHunkFile(hf: HunkFile, ids: ReadonlySet<number>): string {
  return hf.segs.map((s) => ('same' in s ? s.same : ids.has(s.hunk.id) ? s.hunk.newText : s.hunk.oldText)).join('');
}

/** The applied region that holds a 1-based line of the rendered file, or null when the line is unchanged text. */
export function hunkAtLine(hf: HunkFile, ids: ReadonlySet<number>, line: number): number | null {
  let pos = 0;
  for (const s of hf.segs) {
    const applied = 'hunk' in s && ids.has(s.hunk.id);
    const n = lineCount('same' in s ? s.same : applied ? s.hunk.newText : s.hunk.oldText);
    if (line > pos && line <= pos + n) return applied && 'hunk' in s ? s.hunk.id : null;
    pos += n;
  }
  return null;
}

function blobAt(repoDir: string, ref: string, filePath: string): { mode: string; oid: string; text: string } | null {
  if (filePath.includes('\0')) return null;
  const ls = runGit(repoDir, ['--literal-pathspecs', 'ls-tree', ref, '--', filePath], { timeout: 60_000 });
  const m = ls.ok ? /^(100644|100755) blob ([0-9a-f]{40,64})\t/.exec(ls.stdout) : null;
  if (!m) return null;
  const cat = runGit(repoDir, ['cat-file', 'blob', m[2]!], { timeout: 60_000 });
  if (!cat.ok || cat.stdout.length > MAX_SPLIT_BYTES || cat.stdout.includes('\0')) return null;
  if (computeGitBlobOid(cat.stdout, m[2]!.length) !== m[2]) return null;
  return { mode: m[1]!, oid: m[2]!, text: cat.stdout };
}

/** Loads the change still owed to one file (the tree verified so far against the trunk), or null when it cannot be cut byte-exactly. */
export function loadHunkFile(repoDir: string, filePath: string, fromTree: string, trunkRef: string, lineMode: LineCountMode): HunkFile | null {
  const from = blobAt(repoDir, fromTree, filePath);
  const to = blobAt(repoDir, trunkRef, filePath);
  if (!from || !to || from.oid === to.oid) return null;
  const { segs, hunks } = splitIntoHunks(from.text, to.text, lineMode);
  if (hunks.length < 2) return null;
  const hf: HunkFile = { path: filePath, oldMode: from.mode, newMode: to.mode, oidLength: to.oid.length, segs, hunks, landed: new Set() };
  if (renderHunkFile(hf, new Set()) !== from.text || renderHunkFile(hf, new Set(hunks.map((h) => h.id))) !== to.text) return null;
  return hf;
}

/** The file part that takes the file from one set of landed regions to a larger one. */
export function synthFilePart(hf: HunkFile, prevIds: ReadonlySet<number>, nextIds: ReadonlySet<number>, lineMode: LineCountMode): SliceFilePart {
  const prev = renderHunkFile(hf, prevIds);
  const next = renderHunkFile(hf, nextIds);
  const patch = buildGitUnifiedPatch(hf.path, false, prev, next, prevIds.size === 0 ? { oldMode: hf.oldMode, newMode: hf.newMode } : { newMode: hf.newMode });
  const oid = computeGitBlobOid(next, hf.oidLength);
  return {
    path: hf.path, part_id: hf.path + '#part', part_index: 0, total_parts: 0,
    lines: measureDiffPartLines(prev, next, lineMode), members: [], ranges: parsePatchRanges(patch), patch,
    ...(oid ? { expected_blob_oid: oid } : {}),
    expected_mode: hf.newMode,
  };
}
