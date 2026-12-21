/**
 * review-hunks — pure diff-hunk parsing, locus classification, and test-gap / broken-test helpers.
 *
 * Kept as a leaf module (importing only ./frontend-scope and ./review-finding-state) so both lib/review-scope.ts and
 * lib/review-precision.ts (loaded by hook bundles that copy only lib/) share one implementation
 * without pulling scripts/ into hook runtimes.
 */
import { TEST_PATH_ERE } from './frontend-scope';
import { isRank4Severity } from './review-finding-state';

export type Locus = 'diff' | 'fix-range' | 'outside';

/** Lines around a changed hunk that still count as the diff (a missing check right after an added line is the diff's fault). */
export const HUNK_CONTEXT_LINES = 3;

/** Per path, the new-side line ranges a diff touched; `'whole'` for an added, deleted, or untracked file. */
export type HunkMap = Record<string, Array<[number, number]> | 'whole'>;

export interface HunkLocusFinding {
  fingerprint?: string;
  path?: string;
  file?: string;
  line?: number;
  severity?: string;
  category?: string;
  cause?: { path?: string; file?: string; line?: number };
  [key: string]: unknown;
}

export function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Parse `git diff -U0` output (plus untracked paths as whole files) into a hunk
 * map. The diff must be produced with `--src-prefix=a/ --dst-prefix=b/` (the
 * `diff.mnemonicPrefix` setting prints `c/` and `w/` otherwise, and no path
 * would match a finding). A deleted file is a whole changed location too: a
 * finding whose `cause` is a removed export anchors there.
 */
export function parseHunks(diff: string, untracked: readonly string[] = []): HunkMap {
  const map: HunkMap = Object.create(null);
  let current: string | null = null;
  let added = false;
  let removed: string | null = null;
  let oldLeft = 0;
  let newLeft = 0;
  for (const raw of diff.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith('\\')) continue;
      if (line.startsWith('+')) {
        if (newLeft > 0) { newLeft--; continue; }
      } else if (line.startsWith('-')) {
        if (oldLeft > 0) { oldLeft--; continue; }
      } else if (line.startsWith(' ') || (line === '' && oldLeft > 0 && newLeft > 0)) {
        if (oldLeft > 0) oldLeft--;
        if (newLeft > 0) newLeft--;
        continue;
      }
      oldLeft = 0;
      newLeft = 0;
    }
    if (line.startsWith('diff --git ')) { current = null; added = false; removed = null; continue; }
    if (line.startsWith('--- ')) {
      added = line === '--- /dev/null';
      removed = added ? null : normalizePath(line.replace(/^--- (?:a\/)?/, '').replace(/\t.*$/, ''));
      continue;
    }
    if (line.startsWith('+++ ')) {
      if (line === '+++ /dev/null') { if (removed) map[removed] = 'whole'; current = null; continue; }
      current = normalizePath(line.replace(/^\+\+\+ (?:b\/)?/, '').replace(/\t.*$/, ''));
      if (added) map[current] = 'whole';
      else if (!Object.hasOwn(map, current)) map[current] = [];
      continue;
    }
    if (!current) continue;
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!m) continue;
    oldLeft = m[2] === undefined ? 1 : Number(m[2]);
    newLeft = m[4] === undefined ? 1 : Number(m[4]);
    if (map[current] === 'whole') continue;
    const start = Number(m[3]);
    // A pure deletion (+N,0) still marks the line where the code used to be.
    (map[current] as Array<[number, number]>).push([start, newLeft === 0 ? start : start + newLeft - 1]);
  }
  for (const p of untracked) if (p) map[normalizePath(p)] = 'whole';
  return map;
}

/**
 * The lines both hunk maps touched, for the paths in `only` (every path when omitted); other paths keep their range. A fix
 * range read across a merge of the base (`git diff <range-base>`) also holds what that merge brought; in the files the merge
 * changed, only the lines the branch diff touched too are the PR's own change since the range base.
 */
export function intersectHunks(range: HunkMap, diff: HunkMap, only?: ReadonlySet<string>): HunkMap {
  const out: HunkMap = Object.create(null);
  for (const [p, r] of Object.entries(range)) {
    if (only && !only.has(p)) { out[p] = r; continue; }
    const d = Object.hasOwn(diff, p) ? diff[p] : undefined;
    if (d === undefined) continue;
    if (r === 'whole' || d === 'whole') { out[p] = r === 'whole' ? d : r; continue; }
    const both = r.flatMap(([a, b]) => d.filter(([c, e]) => c <= b && a <= e).map(([c, e]): [number, number] => [Math.max(a, c), Math.min(b, e)]));
    if (both.length) out[p] = both;
  }
  return out;
}

export function inHunks(hunks: HunkMap, filePath: string, line: number | undefined, context: number): boolean {
  const key = normalizePath(filePath);
  if (!Object.hasOwn(hunks, key)) return false;
  const ranges = hunks[key]!;
  if (ranges === 'whole' || line === undefined || !Number.isFinite(line)) return true;
  return ranges.some(([a, b]) => line >= a - context && line <= b + context);
}

export function fingerprintPath(fp: unknown): string | undefined {
  if (typeof fp !== 'string' || fp.startsWith('shared-libs:')) return undefined;
  const [filePath] = fp.split(':');
  return filePath || undefined;
}

function fingerprintLine(fp: unknown): number | undefined {
  if (typeof fp !== 'string') return undefined;
  const n = Number(fp.split(':')[1]);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/**
 * Where a finding sits: in the range since the previous pass, in the branch
 * diff, or in code the PR did not change. A `cause` anchor wins over the
 * reported path, so a defect the diff causes in an unchanged caller is the
 * diff's.
 */
export function locusOf(
  finding: HunkLocusFinding,
  diffHunks: HunkMap,
  rangeHunks: HunkMap | null,
  context = HUNK_CONTEXT_LINES,
): Locus {
  const causePath = finding.cause && typeof finding.cause === 'object' ? (typeof finding.cause.path === 'string' ? finding.cause.path : typeof finding.cause.file === 'string' ? finding.cause.file : undefined) : undefined;
  const anchor = causePath ? finding.cause! : finding;
  const filePath = causePath ?? (typeof finding.path === 'string' ? finding.path : typeof finding.file === 'string' ? finding.file : fingerprintPath(finding.fingerprint));
  if (!filePath) return 'outside';
  const line = typeof anchor.line === 'number' ? anchor.line : anchor === finding ? fingerprintLine(finding.fingerprint) : undefined;
  if (rangeHunks && inHunks(rangeHunks, filePath, line, context)) return 'fix-range';
  if (inHunks(diffHunks, filePath, line, context)) return 'diff';
  return 'outside';
}

/** The categories a reviewer uses for a test finding; `testing` is what the Testing specialist's schema emits. */
export const TEST_GAP_CATEGORIES: readonly string[] = [
  'testing', 'tests', 'test-gap', 'test-coverage', 'coverage', 'missing-test', 'untested',
];

export function isTestGapCategory(category: unknown): boolean {
  if (typeof category !== 'string') return false;
  const normalized = category.trim().toLowerCase().replace(/[\s_]+/g, '-');
  return TEST_GAP_CATEGORIES.includes(normalized);
}

/** Optional non-blocking polish/preference categories: note-only from pass 1 on, never edited or triggering another pass. */
export const OPTIONAL_NIT_CATEGORIES: readonly string[] = [
  'nit', 'style', 'naming', 'wording', 'preference', 'formatting', 'readability', 'simplification', 'refactor', 'polish', 'suggestion', 'optional', 'docs-polish',
];

export function isOptionalNitCategory(category: unknown): boolean {
  if (typeof category !== 'string') return false;
  const normalized = category.trim().toLowerCase().replace(/[\s_]+/g, '-');
  return OPTIONAL_NIT_CATEGORIES.includes(normalized);
}

const TEST_PATH = new RegExp(TEST_PATH_ERE);

export function isTestFile(filePath: string): boolean {
  const where = normalizePath(filePath);
  return !!where && TEST_PATH.test(where);
}

/**
 * A CRITICAL test finding placed on a test file the diff does not touch at all: the PR changed nothing in that file, so the
 * reviewer says it fails with the diff, which is the floor's first clause, not a gap. A gap names the code it leaves
 * untested, and a weak, flaky or isolation finding names a test in a file the diff adds or changes, so neither sits on a test
 * file the diff leaves alone.
 */
export function breaksTest(finding: HunkLocusFinding, diffHunks: HunkMap): boolean {
  const rawWhere = typeof finding.path === 'string' ? finding.path : typeof finding.file === 'string' ? finding.file : fingerprintPath(finding.fingerprint);
  const where = rawWhere ? normalizePath(rawWhere) : '';
  return (
    isTestGapCategory(finding.category) &&
    (isRank4Severity(finding.severity) || isRank4Severity(finding.severity_tier)) &&
    !!where &&
    isTestFile(where) &&
    !Object.hasOwn(diffHunks, where)
  );
}
