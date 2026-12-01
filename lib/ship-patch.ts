/**
 * ship-patch: whether the branch's own change to a path is the one a review saw, when the base
 * moved under it (GST-407, GST-384). /ship's finish route and the receipt carry both ask it.
 *
 * Each side is a branch patch: reviewedBase -> reviewed (what the review read) and
 * currentBase -> current (what ships), where each base is that side's merge base with the
 * target branch. A path is
 * - same: the 3-line-context patch-ids match and every hunk sits where the base's change puts it (a
 *   base merge only shifted line numbers; patch-ids ignore positions, so a block moved to an identical
 *   context elsewhere is changed);
 * - context: the +/- lines match hunk for hunk, and each hunk sits where the base's own
 *   change (reviewedBase -> currentBase) puts it, so only context lines the base edited differ.
 *   A hunk whose added lines match but whose removed lines changed with the base (founderstar#563:
 *   the base took SAVE_VERSION 83 under the branch's 84, GST-1561) is changed: the PR's own added
 *   and removed lines must both be the reviewed bytes for a head to count as reviewed (GST-2673).
 *   A context path counts as reviewed (GST-3562 G): its own added and removed lines, file modes
 *   at both heads and symlink targets are the reviewed bytes, and CI on the merged head checks the
 *   base context next to them;
 * - spliced: the base replaced the very lines one of the branch's hunks replaces and the merge kept
 *   both (GST-2975: each current line is the base's new line plus the tokens the branch added), or
 *   the base added or replaced lines at the very spot a branch insertion sits, so the merge chose
 *   the order of the two (GST-3562); the path needs a scoped review of its hunks;
 * - changed: anything else, including the same lines moved to another place, a file-mode change (in either patch, or
 *   between the reviewed and current heads of a context or spliced path), a diff git printed as bytes that are not
 *   UTF-8 (two such bytes decode to the same character, so their comparison is lossy), and any path whose patches
 *   cannot be read (an empty patch on both sides of a path the branch touches). A binary, empty or mode-only
 *   patch has no hunks to place, so it is same when its patch-id matches and changed otherwise.
 * Diffs skip external drivers and textconv, so a configured filter cannot hide a line.
 * Paths reach git as literal pathspecs from NUL-separated listings, so quoted names and glob
 * characters cannot widen or empty a comparison.
 */
import { spawnSync } from './spawn-sync';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EMPTY_PROJECT_CONFIG, scanCandidate } from './gate-diff/index';
import { parseUnifiedDiff } from './gate-diff/git';
import { CARRY_TEST_CODE_GLOBS } from './ship-receipt';
import { matchesAny } from './ship-policy';
import { isGatePath } from './review-depth';
import { TARGETED_BRIEF_FILE, TARGETED_CLASSES, targetedBrief } from './review-targeted';
import { parseConfig, PREGATE_CONFIG_PATH } from './pregate/config';
import { headPolicyDiff } from './pregate/head-policy';
import { CHECK_IDS } from './pregate/index';

export interface PatchSides { reviewedBase: string; reviewed: string; currentBase: string; current: string }
export type PathVerdict = 'same' | 'context' | 'spliced' | 'changed';

function git(repoRoot: string, args: string[], input?: string, env?: NodeJS.ProcessEnv): string | null {
  const r = spawnSync('git', ['-c', 'core.quotepath=off', ...args], { cwd: repoRoot, encoding: 'utf8', input, env, timeout: 120_000, maxBuffer: 256 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}

/** Every path the diff from..to touches (renames as a delete and an add); null when git cannot diff them. */
export function touchedPaths(repoRoot: string, from: string, to: string): Set<string> | null {
  const out = git(repoRoot, ['diff', '-z', '--name-only', '--no-renames', from, to]);
  return out === null ? null : new Set(out.split('\0').filter(Boolean));
}

function pathDiff(repoRoot: string, from: string, to: string, rel: string, context: number, env?: NodeJS.ProcessEnv): string | null {
  return git(repoRoot, ['--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--binary', '--full-index', `-U${context}`, from, to, '--', rel], undefined, env);
}

function patchId(repoRoot: string, diff: string): string | null {
  if (!diff.trim()) return '';
  const out = git(repoRoot, ['patch-id', '--verbatim'], diff);
  return out === null ? null : out.trim().split(/\s+/)[0] ?? '';
}

interface ZeroHunk { oldStart: number; oldCount: number; newStart: number; newCount: number; body: string }

/** The hunks of a zero-context diff; null when it has none to read (binary, mode-only) but is not empty. */
function zeroHunks(diff: string): ZeroHunk[] | null {
  const hunks: ZeroHunk[] = [];
  const lines = diff.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(lines[i]!);
    if (!m) continue;
    const h: ZeroHunk = { oldStart: Number(m[1]), oldCount: m[2] === undefined ? 1 : Number(m[2]), newStart: Number(m[3]), newCount: m[4] === undefined ? 1 : Number(m[4]), body: '' };
    const body: string[] = [];
    let left = h.oldCount + h.newCount;
    while (left > 0 || lines[i + 1]?.startsWith('\\')) {
      const line = lines[++i];
      if (line === undefined) return null;
      if (!line.startsWith('\\')) left--;
      body.push(line);
    }
    h.body = body.join('\n');
    hunks.push(h);
  }
  return hunks.length || !diff.trim() ? hunks : null;
}

/** Where a line of the reviewed base sits in the current base, or null when the base changed it. */
function mapper(base: ZeroHunk[]): (line: number) => number | null {
  return line => {
    let shift = 0;
    for (const h of base) {
      if (h.oldCount > 0 && line >= h.oldStart && line < h.oldStart + h.oldCount) return null;
      const before = h.oldCount > 0 ? h.oldStart + h.oldCount - 1 < line : h.oldStart < line;
      if (before) shift += h.newCount - h.oldCount;
    }
    return line + shift;
  };
}

/**
 * Where a branch hunk at the reviewed base's position lands against the current branch hunk: 'exact' when it sits at the one
 * place the base's change maps it to, 'among' when it is an insertion that sits between the same surviving neighbours but the
 * base added or replaced lines there too, so the merge chose its order against them (GST-3562), and false otherwise.
 */
function sameSpot(r: ZeroHunk, c: ZeroHunk, map: (line: number) => number | null): 'exact' | 'among' | false {
  if (r.oldCount > 0) {
    for (let k = 0; k < r.oldCount; k++) if (map(r.oldStart + k) !== c.oldStart + k) return false;
    return 'exact';
  }
  let below = r.oldStart;
  while (below > 0 && map(below) === null) below--;
  let above = r.oldStart + 1;
  for (let guard = 0; map(above) === null && guard < 100_000; guard++) above++;
  const low = below > 0 ? map(below)! : 0;
  const high = map(above)! - 1;
  if (c.oldStart < low || c.oldStart > high) return false;
  return high > low ? 'among' : 'exact';
}

/**
 * Ids a generator derives from base-side text (GST-2975, #4383): every generated skill file names the shared preamble's
 * content hash, so a base edit to the shared preamble changes that id in every file the branch also regenerated. The
 * comparison reads each side with these ids masked; nothing else in the file is masked.
 */
const GENERATED_IDS: ReadonlyArray<[RegExp, string]> = [[/(gstack shared preamble `)[0-9a-f]{12}(`)/g, '$1<id>$2'], [/^(# gstack shared preamble )[0-9a-f]{12}$/gm, '$1<id>']];
const maskIds = (text: string) => GENERATED_IDS.reduce((t, [re, to]) => t.replace(re, to), text);

/**
 * The path's diffs between two of the sides, read with GENERATED_IDS masked when any side's text carries one (a scratch
 * object directory holds the masked blobs, so the repository gains no object); null masking when a side lacks the path,
 * is binary, or names no id, and the diffs are then the plain ones.
 */
function sideDiffs(repoRoot: string, s: PatchSides, rel: string): { diff: (from: string, to: string, context: number) => string | null; done: () => void } {
  const plain = { diff: (from: string, to: string, context: number) => pathDiff(repoRoot, from, to, rel, context), done: () => {} };
  const refs = [...new Set([s.reviewedBase, s.reviewed, s.currentBase, s.current])];
  const texts = refs.map(ref => spawnSync('git', ['cat-file', 'blob', `${ref}:${rel}`], { cwd: repoRoot, timeout: 120_000, maxBuffer: 256 * 1024 * 1024 }));
  if (texts.some(t => t.status !== 0 || t.stdout.includes(0))) return plain;
  const raw = texts.map(t => t.stdout.toString('utf8'));
  if (!raw.some(t => maskIds(t) !== t)) return plain;
  const objects = git(repoRoot, ['rev-parse', '--git-path', 'objects'])?.trim();
  if (!objects) return plain;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ship-patch-mask-'));
  const env = { ...process.env, GIT_OBJECT_DIRECTORY: dir, GIT_ALTERNATE_OBJECT_DIRECTORIES: path.resolve(repoRoot, objects) };
  const run = (args: string[], input?: string) => spawnSync('git', ['-c', 'core.quotepath=off', ...args], { cwd: repoRoot, env, encoding: 'utf8', input, timeout: 120_000, maxBuffer: 256 * 1024 * 1024 });
  const blobs = new Map(refs.map((ref, i) => [ref, run(['hash-object', '-w', '--stdin'], maskIds(raw[i]!)).stdout.trim()]));
  const done = () => fs.rmSync(dir, { recursive: true, force: true });
  if ([...blobs.values()].some(b => !/^[0-9a-f]{40,64}$/.test(b))) { done(); return plain; }
  return {
    diff: (from, to, context) => {
      const [a, b] = [blobs.get(from)!, blobs.get(to)!];
      const r = run(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--binary', '--full-index', `-U${context}`, a, b]);
      if (r.status !== 0) return null;
      return r.stdout.split('\n').map(l => /^(diff --git|--- |\+\+\+ )/.test(l) ? l.replaceAll(`a/${a}`, `a/${rel}`).replaceAll(`b/${b}`, `b/${rel}`) : l).join('\n');
    },
    done,
  };
}

/** The verdict for one path the branch touches on either side (module header). */
export function comparePath(repoRoot: string, s: PatchSides, rel: string): PathVerdict {
  const r3 = pathDiff(repoRoot, s.reviewedBase, s.reviewed, rel, 3);
  const c3 = pathDiff(repoRoot, s.currentBase, s.current, rel, 3);
  if (r3 === null || c3 === null || (!r3.trim() && !c3.trim()) || r3.includes('\uFFFD') || c3.includes('\uFFFD')) return 'changed';
  const modes = (d: string) => d.split('\n').filter(l => /^(old mode|new mode|new file mode|deleted file mode) /.test(l)).join('\n');
  if (modes(r3) !== modes(c3)) return 'changed';
  const sides = sideDiffs(repoRoot, s, rel);
  try {
    const [mr3, mc3] = [sides.diff(s.reviewedBase, s.reviewed, 3), sides.diff(s.currentBase, s.current, 3)];
    if (mr3 === null || mc3 === null) return 'changed';
    if (!mr3.trim() && !mc3.trim()) return 'same';
    const ids = [patchId(repoRoot, mr3), patchId(repoRoot, mc3)];
    if (ids[0] === null || ids[1] === null) return 'changed';
    const r0 = zeroHunks(sides.diff(s.reviewedBase, s.reviewed, 0) ?? '');
    const c0 = zeroHunks(sides.diff(s.currentBase, s.current, 0) ?? '');
    if (ids[0] === ids[1] && r0 === null) return 'same';
    const b0 = zeroHunks(sides.diff(s.reviewedBase, s.currentBase, 0) ?? '');
    if (!r0?.length || !c0 || !b0 || r0.length !== c0.length) return 'changed';
    const map = mapper(b0);
    let spliced = false;
    for (const [i, h] of r0.entries()) {
      const spot = h.body === c0[i]!.body ? sameSpot(h, c0[i]!, map) : false;
      if (spot === 'exact') continue;
      if (spot !== 'among' && !splicedHunk(h, c0[i]!, b0)) return 'changed';
      spliced = true;
    }
    if (ids[0] === ids[1] && !spliced) return 'same';
    const [rm, cm] = [s.reviewed, s.current].map(ref => git(repoRoot, ['--literal-pathspecs', 'ls-tree', '--full-tree', ref, '--', rel]));
    if (rm == null || cm == null || rm.split(' ')[0] !== cm.split(' ')[0]) return 'changed';
    return spliced ? 'spliced' : 'context';
  } finally {
    sides.done();
  }
}

const TOKEN = /\s+|[\w$.]+|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|[^]/g;
/** The tokens `to` adds to `from` when `from` is `to` with tokens left out (a greedy embedding), else null. */
function insertedTokens(from: string, to: string): string[] | null {
  const [f, t] = [from.match(TOKEN) ?? [], to.match(TOKEN) ?? []];
  const added: string[] = [];
  let k = 0;
  for (const tok of t) { if (k < f.length && tok === f[k]) k++; else added.push(tok); }
  return k === f.length ? added : null;
}

/**
 * A hunk the base merge spliced (GST-2975, ghome#16): the base replaced exactly the lines the branch's hunk replaces, line
 * for line, and each current line is the base's new line with the very tokens the branch added to the reviewed line, as
 * when both sides appended an entry to one expected-value list. The branch removes nothing on those lines, so its own change
 * is the reviewed one and the merge only kept both; the caller still routes the path to a scoped reader (spliced), never
 * through silently.
 */
function splicedHunk(r: ZeroHunk, c: ZeroHunk, base: ZeroHunk[]): boolean {
  if (!r.oldCount || r.oldCount !== r.newCount || c.oldCount !== r.oldCount || c.newCount !== r.newCount) return false;
  const b = base.find(h => h.oldStart === r.oldStart && h.oldCount === r.oldCount && h.newCount === r.oldCount && h.newStart === c.oldStart);
  if (!b) return false;
  const side = (h: ZeroHunk, sign: string) => h.body.split('\n').filter(l => l.startsWith(sign)).map(l => l.slice(1));
  const [rm, ra, cm, ca, bm, ba] = [side(r, '-'), side(r, '+'), side(c, '-'), side(c, '+'), side(b, '-'), side(b, '+')];
  if (rm.join('\n') !== bm.join('\n') || cm.join('\n') !== ba.join('\n')) return false;
  return rm.every((was, k) => {
    const mine = insertedTokens(was, ra[k]!);
    const kept = insertedTokens(cm[k]!, ca[k]!);
    return !!mine?.length && !!kept && mine.length === kept.length && mine.every((x, j) => x === kept[j]);
  });
}

/**
 * Whether the current base already holds the reviewed change to a path the branch no longer changes (GST-1399): a
 * three-way merge of reviewedBase -> reviewed into currentBase leaves currentBase's bytes, as when the base absorbed the
 * child's hunk. A post-review revert to the base's content leaves the reviewed change out of the base, so it is not held,
 * and a reviewed mode change (executable bit, symlink) is held only when the base has the reviewed mode. A path missing on
 * any side is not held.
 */
export function baseHolds(repoRoot: string, s: PatchSides, rel: string): boolean {
  const blobs = [s.currentBase, s.reviewedBase, s.reviewed].map(ref => {
    const r = spawnSync('git', ['cat-file', 'blob', `${ref}:${rel}`], { cwd: repoRoot, timeout: 120_000, maxBuffer: 256 * 1024 * 1024 });
    return r.status === 0 ? r.stdout : null;
  });
  if (blobs.some(b => b === null)) return false;
  const [mc, mb, mr] = [s.currentBase, s.reviewedBase, s.reviewed].map(ref => git(repoRoot, ['--literal-pathspecs', 'ls-tree', '--full-tree', ref, '--', rel])?.split(' ')[0]);
  if (!mc || !mr || (mr !== mb && mr !== mc)) return false;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ship-patch-'));
  try {
    const files = blobs.map((b, i) => { const f = path.join(dir, String(i)); fs.writeFileSync(f, b!); return f; });
    const merged = spawnSync('git', ['merge-file', '-p', '-q', ...files], { cwd: repoRoot, timeout: 120_000, maxBuffer: 256 * 1024 * 1024 });
    return merged.status === 0 && merged.stdout.equals(blobs[0]!);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function hunkTexts(diff: string): string[] {
  return diff.split(/^(?=@@ )/m).slice(1).map(h => h.replace(/^@@ [^@]*@@/, '@@'));
}

/** The most branch +/- lines one packet section may hold; a path with a longer section takes the full loop instead. */
export const PACKET_SECTION_CAP = 200;
/** The most lines the base's change section may hold before its uncounted lines count again (GST-1226). */
export const BASE_SECTION_CEILING = 2000;

/**
 * The scoped-review packet: per context path, the hunks that differ between the two branch patches and the base's own
 * change; per test path, its test hunks. `over` names every path with a section past PACKET_SECTION_CAP: one reviewer
 * cannot be shown all of it, so the caller sends it to the full loop. Only the branch's own +/- lines count toward the cap:
 * the context lines and headers of its hunks, which a base merge can move (GST-2229, founderstar#802), and the base's change,
 * already merged at base (GST-1226), are shown but not counted until the base's change passes BASE_SECTION_CEILING lines.
 */
export function contextPacket(repoRoot: string, s: PatchSides, paths: readonly string[], tests: readonly string[] = [], bounded: Readonly<Record<string, BoundedKind>> = {}): { text: string; over: string[]; sha256: string } {
  const over = new Set<string>();
  let current = '';
  const own = (line: string) => /^[+-]/.test(line);
  const fence = (label: string, body: string, counts: (line: string) => boolean = () => true) => {
    if (body.split('\n').filter(counts).length > PACKET_SECTION_CAP) over.add(current);
    return `${label}\n\`\`\`diff\n${body.trimEnd()}\n\`\`\`\n`;
  };
  const late = Object.keys(bounded).sort();
  const sides = `reviewed ${s.reviewed.slice(0, 12)} against ${s.reviewedBase.slice(0, 12)}; current ${s.current.slice(0, 12)} against ${s.currentBase.slice(0, 12)}.`;
  const parts = [paths.length || !late.length
    ? `# Scoped review: the base merge changed the reviewed hunks\n\n${sides} The branch added the same tokens it added at review, and the merge kept them beside the base's edit to the same or nearby lines; read whether the merge kept their meaning next to the base's edit (an entry, a version or a number the base also took). Report clean, or findings at the blocking floor.\n`
    : `# Scoped review: edits that landed after the review bound\n\n${sides}\n`];
  if (late.length) parts.push(`Bounded edits since review in ${late.map(p => `${p} (${bounded[p]})`).join(', ')}: each landed after the review bound, and its kind was proven from the diff; this one read replaces another review round (docs/review-policy.md#bounded-post-review-edits). Read every line under "Changed since review" as gate code. Audit prose is policy text agents follow: flag any change to what a gate, cap, reviewer, approval or exception does. A lanes edit maps files to tests: flag a glob that marks files covered by tests that do not exercise them. A bookkeeping row is an exemption or a limit: flag a row that moves an exemption onto code it should not cover, or raises a limit without a reason in the diff. Read them through the targeted brief at the end for money, gate, auth and secret wording. Report clean, or findings at the blocking floor.\n`);
  if (tests.length) parts.push(`Test code changed since review in ${tests.join(', ')}: read whether each test still checks what it did (no weakened or bypassed assertion, early return, new exemption, skip or mock). Report clean, or findings at the blocking floor.\n`);
  const base = late.length ? boundedBaseline(repoRoot, s.reviewed, s, late) : { ref: s.reviewed, failed: new Set<string>(), done: () => {} };
  try {
    for (const rel of [...paths, ...tests, ...late]) {
      current = rel;
      const r = hunkTexts(pathDiff(repoRoot, s.reviewedBase, s.reviewed, rel, 3) ?? '');
      const c = hunkTexts(pathDiff(repoRoot, s.currentBase, s.current, rel, 3) ?? '');
      const b = hunkTexts(pathDiff(repoRoot, s.reviewedBase, s.currentBase, rel, 3) ?? '').join('');
      const changed = rel in bounded ? (base.failed.has(rel) ? pathDiff(repoRoot, s.reviewed, s.current, rel, 3) : pathDiff(repoRoot, base.ref, s.current, rel, 3, base.env)) ?? '' : '';
      parts.push(`## ${rel}\n`, ...(rel in bounded ? [fence('Changed since review', changed)] : []), fence('Reviewed hunks', r.filter(h => !c.includes(h)).join(''), own), fence('Current hunks', c.filter(h => !r.includes(h)).join(''), own),
        fence("The base's change", b, b.split('\n').length > BASE_SECTION_CEILING ? undefined : () => false));
    }
  } finally { base.done(); }
  if (late.length) parts.push(`## Targeted brief (${TARGETED_CLASSES.join(', ')})\n\n${packetBrief()}\n`);
  const text = parts.join('\n');
  return { text, over: [...over], sha256: createHash('sha256').update(text).digest('hex') };
}

/** The targeted brief with every class's block, as a bounded packet carries it; receipt write checks a packet holds it. */
export function packetBrief(): string {
  return targetedBrief(fs.readFileSync(TARGETED_BRIEF_FILE, 'utf8'), TARGETED_CLASSES);
}

/**
 * A test code file outside shared helpers and fixtures: `*.test.*`, `*.spec.*` and `*_test.go` anywhere, and the
 * name-only conventions (`test_*.py`, `*Test.java`, `*Tests.swift`, …) only under a test directory, since product
 * files can carry those names (`src/main/java/ABTest.java`). A path the base policy's `test_code` globs declare counts too
 * (GDScript's `tests/*_check.gd`, GST-1604), never one under `.gstack/` or `.github/`. A change to one gets the scoped review,
 * not the full loop.
 */
export function isTestCode(rel: string, declared: readonly string[] = []): boolean {
  if (/(^|\/)(helpers|fixtures|__fixtures__|__snapshots__)\//.test(rel)) return false;
  if (!/^\.(gstack|github)\//.test(rel) && matchesAny(declared, rel)) return true;
  if (!matchesAny(CARRY_TEST_CODE_GLOBS, rel)) return false;
  return /\.(test|spec)\.[^/]+$|_test\.go$/.test(rel) || /(^|\/)(test|tests|spec|__tests__|src\/test|[^/]+Tests)\//.test(rel);
}

/**
 * Test paths whose change from..to needs review: any removed or changed line (a weakened assertion or a changed
 * expected value carries no gate tag) except a literal-only rewrite, a gate edit lib/gate-diff tags (a skipped test, a
 * snapshot, a relaxed gate value), or a diff the scan cannot read. The rest still get the scoped reader of their test
 * hunks (lib/ship-release.ts route).
 */
export function gateEditedPaths(repoRoot: string, from: string, to: string, paths: readonly string[]): Set<string> | null {
  const tagged = gateTaggedPaths(repoRoot, from, to, paths);
  if (!tagged) return null;
  const removed = paths.filter(p => {
    const d = pathDiff(repoRoot, from, to, p, 0);
    if (d === null || /^(Binary files |GIT binary patch)/m.test(d)) return true;
    const at = d.search(/^@@ /m);
    return at >= 0 && d.slice(at).split('\n').some(l => l.startsWith('-')) && !literalOnly(d, git(repoRoot, ['show', `${to}:${p}`]));
  });
  return new Set([...tagged, ...removed]);
}

/** Paths with a hunk lib/gate-diff tags, or a diff its scan cannot read; null when git cannot diff them. */
function gateTaggedPaths(repoRoot: string, from: string, to: string, paths: readonly string[], env?: NodeJS.ProcessEnv): Set<string> | null {
  if (!paths.length) return new Set();
  const diff = git(repoRoot, ['--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', from, to, '--', ...paths], undefined, env);
  if (diff === null) return null;
  const scan = scanCandidate({ files: parseUnifiedDiff(diff), commits: [], project: EMPTY_PROJECT_CONFIG, specIsTestPath: true, candidate: 'route', artifact: '' });
  return new Set([...scan.hunks.filter(h => h.tags.length > 0).map(h => h.path), ...scan.unsupportedPaths.map(u => u.path)]);
}

const CHECK_CALL = /\b(expect|assert\w*|should|skip|only|todo|each|test|it|describe|bench)\b|\.to[A-Z]/;
const QUOTED = /(['"])(?:\\.|(?!\1)[^\\\n])*\1/g;
const CODE_IN_STRING = /#\{|\$\{|\b[fFrRbB]{1,2}['"]/;
const STATEMENT_END = /(;|\}|=>\s*\{|\)\s*\{)\s*$/;
/**
 * A zero-context diff whose every hunk swaps lines one for one, each pair the same once quoted strings are emptied, in
 * statements with no assertion or test call (the changed line and the lines above it back to the previous statement's end in
 * `after`, blank lines included, outside any template literal): a test literal changed (a fixture value the secrets scan flagged, GST-1276 instance 5), never a check or an
 * expected value. Template literals, interpolated strings and prefixed (f, r, b) strings do not count, since they can hold code.
 */
function literalOnly(diff: string, after: string | null): boolean {
  const hunks = zeroHunks(diff);
  if (!hunks?.length || after === null) return false;
  const text = after.split('\n');
  const statement = (n: number) => { const out = [text[n - 1] ?? '']; for (let k = n - 2; k >= 0 && !STATEMENT_END.test(text[k]!); k--) out.push(text[k]!); return out; };
  const inTemplate = (n: number) => (text.slice(0, n - 1).join('\n').match(/`/g)?.length ?? 0) % 2 === 1;
  return hunks.every(h => {
    const lines = h.body.split('\n');
    const minus = lines.filter(l => l.startsWith('-')).map(l => l.slice(1));
    const plus = lines.filter(l => l.startsWith('+')).map(l => l.slice(1));
    const bare = (l: string) => l.replace(QUOTED, '$1$1');
    return minus.length === plus.length && minus.every((m, i) => m !== plus[i] && !CODE_IN_STRING.test(m + plus[i]) && bare(m) === bare(plus[i]!)
      && !CHECK_CALL.test(bare(m)) && !inTemplate(h.newStart + i) && !statement(h.newStart + i).some(l => CHECK_CALL.test(l.replace(QUOTED, '$1$1'))));
  });
}

export type BoundedKind = 'audit prose' | 'lanes' | 'bookkeeping';
/** The most lines (added plus removed) one bounded path may change since review. */
export const BOUNDED_LINES = 20;
export interface BoundedInput {
  sides?: PatchSides; reviewed: string; now: string; base: string; candidates: readonly string[];
  /** The Step 14.5 post-audit snapshot's `hashes` (path -> blob), or null when finish could not read it. */
  audited: Readonly<Record<string, string | null>> | null;
  /** origin/<base>'s ship-policy `bookkeeping` globs. */
  bookkeeping: readonly string[];
}
export interface BoundedRefusal { path: string; reason: string; fix: string }

/** Policy prose an agent reads that a docs audit may correct: docs/*.md and the root AGENTS.md or CLAUDE.md, never a gate path. */
export const auditProse = (p: string) => (/^docs\/[^/]+\.md$/.test(p) || /^(AGENTS|CLAUDE)\.md$/.test(p)) && !isGatePath(p);

/**
 * The post-review edits finish may send to one scoped reader instead of Steps 5–11.5 (GST-1276, GST-1311), each kind proven
 * from the diff: audit prose whose bytes now are the ones the post-audit snapshot recorded; a .gstack/pregate.json change that
 * only adds lanes over the reviewed copy (pregate's own headPolicyDiff); a file the base policy declares bookkeeping. Every
 * kind needs both base sides, at most BOUNDED_LINES changed lines, readable text and no gate-scan tag. A candidate of a kind
 * that fails a proof is refused with the reason and the fix; any other path is not a candidate.
 */
/** Build a scratch tree merging base changes onto reviewed for candidates when the base moved, leaving .git untouched. */
function boundedBaseline(repoRoot: string, reviewed: string, sides: PatchSides | undefined, candidates: readonly string[]): { ref: string; env?: NodeJS.ProcessEnv; failed: Set<string>; done: () => void } {
  const okPlain = { ref: reviewed, failed: new Set<string>(), done: () => {} };
  if (!candidates.length || !sides || sides.reviewedBase === sides.currentBase) return okPlain;
  const allFailed = () => ({ ref: reviewed, failed: new Set(candidates), done: () => {} });
  const objects = git(repoRoot, ['rev-parse', '--git-path', 'objects'])?.trim();
  const revSha = git(repoRoot, ['rev-parse', '--verify', '--quiet', reviewed])?.trim();
  if (!objects || !revSha) return allFailed();
  const failed = new Set<string>();
  const updates: Array<readonly [string, { absent: true } | { mode: string; bytes: Buffer }]> = [];
  for (const p of candidates) {
    const m = mergedBaseline(repoRoot, sides, p);
    if (m === null) failed.add(p); else updates.push([p, m]);
  }
  if (!updates.length) return { ref: reviewed, failed, done: () => {} };
  let dir: string;
  try { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ship-patch-bounded-')); } catch { return allFailed(); }
  const objDir = path.join(dir, 'objects');
  fs.mkdirSync(objDir);
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OBJECT_DIRECTORY: objDir, GIT_ALTERNATE_OBJECT_DIRECTORIES: path.resolve(repoRoot, objects), GIT_INDEX_FILE: path.join(dir, 'index') };
  const done = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    if (git(repoRoot, ['read-tree', revSha], undefined, env) === null) { done(); return allFailed(); }
    const lines: string[] = [];
    for (const [p, m] of updates) {
      if ('absent' in m) { lines.push(`0 ${'0'.repeat(revSha.length)}\t${p}\0`); continue; }
      const hashed = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: repoRoot, env, input: m.bytes, encoding: 'utf8', timeout: 60_000, maxBuffer: 256 * 1024 * 1024 });
      const sha = hashed.status === 0 ? hashed.stdout.trim() : '';
      if (!/^[0-9a-f]{40,64}$/.test(sha)) { done(); return allFailed(); }
      lines.push(`${m.mode} blob ${sha}\t${p}\0`);
    }
    if (git(repoRoot, ['update-index', '-z', '--index-info'], lines.join(''), env) === null) { done(); return allFailed(); }
    const tree = git(repoRoot, ['write-tree'], undefined, env)?.trim();
    if (!tree || !/^[0-9a-f]{40,64}$/.test(tree)) { done(); return allFailed(); }
    return { ref: tree, env, failed, done };
  } catch { done(); return allFailed(); }
}

export function boundedPaths(repoRoot: string, i: BoundedInput): { kinds: Record<string, BoundedKind>; refused: BoundedRefusal[] } {
  const kinds: Record<string, BoundedKind> = {};
  const refused: BoundedRefusal[] = [];
  const full = 'take Steps 5–11.5';
  const kindOf = (p: string): BoundedKind | null => auditProse(p) ? 'audit prose' : p === PREGATE_CONFIG_PATH ? 'lanes' : matchesAny([...i.bookkeeping], p) ? 'bookkeeping' : null;
  const candidates = i.candidates.filter(p => kindOf(p));
  const base = boundedBaseline(repoRoot, i.reviewed, i.sides, candidates);
  try {
    const tagged = candidates.length ? gateTaggedPaths(repoRoot, base.ref, i.now, candidates, base.env) : new Set<string>();
    const blob = (tree: string, p: string) => git(repoRoot, ['rev-parse', '--verify', '--quiet', `${tree}:${p}`], undefined, base.env)?.trim() ?? null;
    for (const p of candidates) {
      const kind = kindOf(p)!;
      const refuse = (reason: string, fix: string) => refused.push({ path: p, reason, fix });
      if (!i.sides) { refuse('needs --reviewed-base', 'rerun finish with --reviewed-base <the merge base saved with the reviewed tree>'); continue; }
      if (base.failed.has(p)) { refuse('could not build a clean base-merged baseline (merge conflict or non-text entry)', full); continue; }
      const stat = git(repoRoot, ['--literal-pathspecs', 'diff', '--numstat', '--no-renames', base.ref, i.now, '--', p], undefined, base.env)?.trim().split(/\s+/) ?? [];
      const lines = Number(stat[0]) + Number(stat[1]);
      if (!Number.isFinite(lines)) { refuse('is binary or unreadable', full); continue; }
      if (lines > BOUNDED_LINES) { refuse(`changed ${lines} lines since review (at most ${BOUNDED_LINES})`, full); continue; }
      if (!tagged || tagged.has(p)) { refuse(tagged ? 'carries a hunk the gate scan tagged' : 'could not be gate-scanned', full); continue; }
      if (kind === 'bookkeeping' && (isGatePath(p) || /^\.(gstack|github)\//.test(p))) { refuse('is a gate path or under .gstack/ or .github/, never bookkeeping', full); continue; }
      if (kind === 'audit prose') {
        const recorded = i.audited?.[p];
        if (!recorded) { refuse('is not a doc the Step 14.5 audit snapshot recorded', 'include it in the audit (--docs), or ' + full); continue; }
        if (blob(i.now, p) !== recorded) { refuse('is not the bytes the post-audit snapshot recorded (edited after the audit)', 'restore the audited bytes, or ' + full); continue; }
      }
      if (kind === 'lanes') {
        const [refText, headText] = [base.ref, i.now].map(tree => git(repoRoot, ['show', `${tree}:${p}`], undefined, base.env));
        const [ref, head] = [refText, headText].map(t => t === null ? null : parseConfig(t, CHECK_IDS));
        if (!ref || !head || ref.errors.length || head.errors.length) { refuse('does not parse at both the reviewed and the current tree', full); continue; }
        const canon = (v: unknown): string => Array.isArray(v) ? `[${v.map(canon)}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`)}}` : JSON.stringify(v);
        const [was, now] = [refText!, headText!].map(t => JSON.parse(t) as Record<string, unknown>);
        const moved = [...new Set([...Object.keys(was), ...Object.keys(now)])].find(k => k !== 'dependencies' && canon(was[k]) !== canon(now[k]));
        if (moved) { refuse(`changes ${moved}; a lanes edit changes only dependencies`, full); continue; }
        const d = headPolicyDiff(ref.config, head.config, i.base);
        if (d.loosens.length) { refuse(`loosens the reviewed policy: ${d.loosens[0]}`, 'restore what it removed (a [] declaration lands on the base first), or ' + full); continue; }
        if (!Object.keys(d.adds).length) { refuse('adds no lane', full); continue; }
      }
      kinds[p] = kind;
    }
  } finally { base.done(); }
  return { kinds, refused };
}

export interface ScopedReview { paths: string[]; reviewer: string; verdict: 'clean'; head?: string; tree?: string; packet_sha256?: string }

/** A clean scoped review that covers every context path at this head or tree, or why it does not stand. */
export function readScopedReview(file: string, bind: { head?: string; tree?: string }, paths: readonly string[]): { ok: true; review: ScopedReview } | { ok: false; message: string } {
  let v: any;
  try { v = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { ok: false, message: `${file} is not readable JSON (${(e as Error).message.split('\n')[0]})` }; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, message: `${file} must be { paths, reviewer, verdict, head|tree }` };
  if (v.verdict !== 'clean') return { ok: false, message: `the scoped review is ${JSON.stringify(v.verdict)}, not clean: fix its findings and run the full loop` };
  if (typeof v.reviewer !== 'string' || !v.reviewer.trim()) return { ok: false, message: 'the scoped review names no reviewer' };
  for (const key of ['head', 'tree'] as const) {
    if (bind[key] && v[key] !== bind[key]) return { ok: false, message: `the scoped review is for ${key} ${String(v[key] ?? 'none').slice(0, 12)}, not ${bind[key]!.slice(0, 12)}` };
  }
  const covered = Array.isArray(v.paths) ? v.paths.filter((p: unknown) => typeof p === 'string') : [];
  const missing = paths.filter(p => !covered.includes(p));
  if (missing.length) return { ok: false, message: `the scoped review does not cover ${missing.slice(0, 5).join(', ')}` };
  return { ok: true, review: { paths: covered, reviewer: v.reviewer.trim(), verdict: 'clean', ...(v.head ? { head: v.head } : {}), ...(v.tree ? { tree: v.tree } : {}), ...(typeof v.packet_sha256 === 'string' ? { packet_sha256: v.packet_sha256 } : {}) } };
}

/**
 * Whether a path the carry calls changed is the reviewed branch change replayed onto the current base and nothing else
 * (HARN-172 on harness-evals #625): the base's own change landed some of the branch's hunks byte for byte (both sides deleted
 * the same JSON entry), so they left the branch's diff, which the product patch-id reads as a change. Absorbed only when
 * `git merge-file` of reviewedBase -> reviewed onto currentBase is clean and gives current's exact bytes, with the mode the same
 * three-way rule gives; a conflict, a hunk dropped or edited in the resolution, a binary or a non-file entry is not.
 */
type TreeFile = { key: string; mode: string; sha: string };
function treeFile(repoRoot: string, ref: string, rel: string): TreeFile | null {
  const r = spawnSync('git', ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', ref, '--', rel], { cwd: repoRoot, encoding: 'utf8', timeout: 60_000 });
  if (r.status !== 0) return null;
  const rows = r.stdout.split('\0').filter(Boolean);
  if (rows.length > 1 || rows.some(e => e.slice(e.indexOf('\t') + 1) !== rel)) return null;
  const [mode, type, sha] = (rows[0] ?? '').split('\t')[0]!.split(' ');
  return rows.length ? (type === 'blob' ? { key: `${mode} ${sha}`, mode: mode!, sha: sha! } : null) : { key: '', mode: '', sha: '' };
}
const readBlob = (repoRoot: string, sha: string) => spawnSync('git', ['cat-file', 'blob', sha], { cwd: repoRoot, timeout: 60_000, maxBuffer: 256 * 1024 * 1024 });

/** Clean three-way merge of reviewedBase -> reviewed onto currentBase for one file; null on conflict, binary or non-file entry. */
function mergedBaseline(repoRoot: string, s: PatchSides, rel: string): { absent: true } | { mode: string; bytes: Buffer } | null {
  const [rb, rv, cb] = [s.reviewedBase, s.reviewed, s.currentBase].map(ref => treeFile(repoRoot, ref, rel));
  if (!rb || !rv || !cb) return null;
  const replay = (b: string, r: string, c: string) => (r === b ? c : c === b || c === r ? r : null);
  if (!rb.sha || !rv.sha || !cb.sha) {
    const direct = replay(rb.key, rv.key, cb.key);
    if (direct === null) return null;
    if (!direct) return { absent: true };
    const [mode, sha] = direct.split(' ') as [string, string];
    if (mode !== '100644' && mode !== '100755') return null;
    const b = readBlob(repoRoot, sha);
    return b.status === 0 && !b.stdout.includes(0) ? { mode, bytes: Buffer.from(b.stdout) } : null;
  }
  const mode = replay(rb.mode, rv.mode, cb.mode);
  if (!mode || [rb, rv, cb].some(e => e.mode !== '100644' && e.mode !== '100755')) return null;
  const blobs = [cb, rb, rv].map(e => readBlob(repoRoot, e.sha));
  if (blobs.some(b => b.status !== 0 || b.stdout.includes(0))) return null;
  let dir: string;
  try { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ship-patch-absorbed-')); } catch { return null; }
  try {
    const files = ['current-base', 'reviewed-base', 'reviewed'].map((n, i) => { const f = path.join(dir, n); fs.writeFileSync(f, blobs[i]!.stdout); return f; });
    const merged = spawnSync('git', ['merge-file', '-p', '-q', ...files], { cwd: repoRoot, timeout: 60_000, maxBuffer: 256 * 1024 * 1024 });
    return merged.status === 0 ? { mode, bytes: Buffer.from(merged.stdout) } : null;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

export function absorbedByBase(repoRoot: string, s: PatchSides, rel: string): boolean {
  const [rb, rv, cb, cv] = [s.reviewedBase, s.reviewed, s.currentBase, s.current].map(ref => treeFile(repoRoot, ref, rel));
  if (!rb || !rv || !cb || !cv) return false;
  const replay = (b: string, r: string, c: string) => (r === b ? c : c === b || c === r ? r : null);
  if (!rb.sha || !rv.sha || !cb.sha || !cv.sha) return replay(rb.key, rv.key, cb.key) === cv.key;
  const merged = mergedBaseline(repoRoot, s, rel);
  if (!merged || 'absent' in merged || merged.mode !== cv.mode) return false;
  const cur = readBlob(repoRoot, cv.sha);
  return cur.status === 0 && !cur.stdout.includes(0) && merged.bytes.equals(Buffer.from(cur.stdout));
}
