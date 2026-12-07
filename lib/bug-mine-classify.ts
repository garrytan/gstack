/**
 * Pure classification and ranking helpers for gstack-bug-mine.
 * Zero external dependencies and zero I/O.
 */

export type FileCategory = 'production' | 'test' | 'noise';

export interface FileNumstat {
  path: string;
  oldPath?: string;
  insertions: number;
  deletions: number;
  binary: boolean;
}

export interface RawCommit {
  sha: string;
  date: string;
  subject: string;
  body: string;
  files: FileNumstat[];
}

export interface DiffStats {
  insertions: number;
  deletions: number;
  totalLines: number;
  prodLines: number;
  filesChanged: number;
}

export interface RecurrenceInfo {
  maxFileBugFixes: number;
  hotspotFile: string;
  fileBugCounts: Record<string, number>;
}

export interface BugCandidate {
  sha: string;
  shortSha: string;
  date: string;
  subject: string;
  signals: string[];
  productionFiles: string[];
  testFiles: string[];
  otherFiles: string[];
  diffStats: DiffStats;
  recurrence: RecurrenceInfo;
  score: number;
}

export interface FileHotspot {
  file: string;
  bugFixCount: number;
  latestDate: string;
  commits: string[];
}

const NOISE_EXACT_NAMES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'cargo.lock',
  'poetry.lock',
  'pipfile.lock',
  'uv.lock',
  'go.sum',
  'gemfile.lock',
  'composer.lock',
  'flake.lock',
  'npm-shrinkwrap.json',
  '.gitignore',
  '.gitattributes',
  '.gitmodules',
  '.editorconfig',
  '.npmrc',
  '.nvmrc',
  '.prettierrc',
  '.eslintrc',
  'license',
  'license.md',
  'license.txt',
  'notice',
  'notice.md',
  'changelog',
  'changelog.md',
  'readme',
  'readme.md',
]);

const NOISE_EXT_RE =
  /\.(?:md|mdx|rst|txt|adoc|png|jpe?g|gif|webp|svg|ico|pdf|woff2?|ttf|eot|otf|mp4|mov|webm|mp3|wav|zip|tar|gz|bz2|xz|map|snap)$/i;
const NOISE_MINIFIED_RE = /\.min\.(?:js|css)$/i;
const NOISE_DIR_SEGMENTS = new Set(['docs', 'doc', 'changelog.d', '.github', '.vscode', '.idea']);

const TEST_DIR_SEGMENTS = new Set([
  'test',
  'tests',
  '__tests__',
  'spec',
  'specs',
  'e2e',
  'fixtures',
  '__fixtures__',
  '__mocks__',
  'testdata',
]);

const TEST_BASENAME_RE =
  /(?:[._-](?:test|spec|stories|story)\.[^.]+$|^test_[^/]+\.[^.]+$|Test(?:s)?\.(?:java|kt|cs|swift|m|scala)$|_test\.(?:go|rs|py|rb|ts|js)$)/i;

const NON_FIX_CONVENTIONAL_RE =
  /^(?:feat|docs|chore|style|ci|build|perf|test|refactor|wip)(?:\([^)]+\))?!?:\s/i;
const CONVENTIONAL_FIX_RE = /^fix(?:\([^)]+\))?!?:\s/i;
export const REVERT_SUBJECT_RE = /^revert\b/i;
export const REVERT_BODY_RE = /\bthis reverts commit [0-9a-f]{7,64}\b/i;
const RELEASE_BUMP_RE = /^(?:v?\d+\.\d+\.\d+\b|bump version\b|release\s+v?\d+\.\d+)/i;

const EXPLICIT_BUG_WORD_RE =
  /\b(?:bug|bugfix|hotfix|regression|crash(?:es|ed|ing)?|panic|race condition|deadlock|memory leak|null pointer|off-by-one|infinite loop|corrupt(?:ion|ed)?|double[- ]free|use[- ]after[- ]free|overflow|underflow)\b/i;
const GENERAL_FIX_SUBJECT_RE =
  /\b(?:fix(?:es|ed|ing)?|broken|repair(?:s|ed|ing)?|prevent(?:s|ed)?\s+(?:crash|panic|hang|leak|corruption))\b/i;
const ISSUE_FIX_REF_RE = /\b(?:fix(?:es|ed)?|bug)\s+#\d+\b/i;
const ISSUE_CLOSE_REF_RE = /\b(?:close[sd]?|resolve[sd]?)\s+#\d+\b/i;

export function normalizePosixPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function compareIsoDatesDesc(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return tb - ta;
  return b.localeCompare(a);
}

function isNewerDate(candidate: string, current: string): boolean {
  const tc = Date.parse(candidate);
  const tcur = Date.parse(current);
  if (!Number.isNaN(tc) && !Number.isNaN(tcur)) return tc > tcur;
  return candidate > current;
}

export function classifyPath(filePath: string): FileCategory {
  const norm = normalizePosixPath(filePath);
  const parts = norm.split('/').filter(Boolean);
  if (parts.length === 0) return 'noise';

  const base = parts[parts.length - 1]!;
  const lowerBase = base.toLowerCase();
  const dirParts = parts.slice(0, -1).map((p) => p.toLowerCase());

  if (NOISE_EXACT_NAMES.has(lowerBase)) return 'noise';
  if (NOISE_MINIFIED_RE.test(lowerBase) || NOISE_EXT_RE.test(lowerBase)) return 'noise';
  if (dirParts.some((seg) => NOISE_DIR_SEGMENTS.has(seg))) return 'noise';
  if (lowerBase.startsWith('.prettierrc') || lowerBase.startsWith('.eslintrc')) return 'noise';

  if (TEST_BASENAME_RE.test(base)) return 'test';
  if (dirParts.some((seg) => TEST_DIR_SEGMENTS.has(seg))) return 'test';

  return 'production';
}

export function detectBugSignals(subject: string, body: string): string[] {
  const cleanSubject = subject.trim();
  if (!cleanSubject || RELEASE_BUMP_RE.test(cleanSubject)) return [];

  const signals: string[] = [];
  const isNonFixConventional = NON_FIX_CONVENTIONAL_RE.test(cleanSubject);

  if (CONVENTIONAL_FIX_RE.test(cleanSubject)) signals.push('conventional-fix');
  if (REVERT_SUBJECT_RE.test(cleanSubject) || REVERT_BODY_RE.test(body)) signals.push('revert');
  if (EXPLICIT_BUG_WORD_RE.test(cleanSubject)) signals.push('bug-keyword');

  if (isNonFixConventional) {
    return signals.filter((s) => s === 'revert' || s === 'bug-keyword');
  }

  if (GENERAL_FIX_SUBJECT_RE.test(cleanSubject) && !signals.includes('conventional-fix')) {
    signals.push('fix-subject');
  }
  if (ISSUE_FIX_REF_RE.test(cleanSubject) || ISSUE_FIX_REF_RE.test(body)) {
    signals.push('issue-fix-ref');
  } else if (
    (ISSUE_CLOSE_REF_RE.test(cleanSubject) || ISSUE_CLOSE_REF_RE.test(body)) &&
    (signals.length > 0 || EXPLICIT_BUG_WORD_RE.test(body))
  ) {
    signals.push('issue-close-ref');
  } else if (signals.length === 0 && /\bregression\b/i.test(body)) {
    signals.push('regression-body');
  }

  return signals;
}

function parentModule(filePath: string): string {
  const norm = normalizePosixPath(filePath);
  const idx = norm.lastIndexOf('/');
  return idx === -1 ? '.' : norm.slice(0, idx);
}

export function scoreCandidate(
  prodFiles: readonly string[],
  testFiles: readonly string[],
  prodDiffLines: number,
  signals: readonly string[],
  maxFileRecurrence: number,
  avgModuleRecurrence: number,
): number {
  const recurrenceScore = maxFileRecurrence * 25 + Math.min(Math.round(avgModuleRecurrence), 10) * 5;
  const prodCount = prodFiles.length;
  const localityScore =
    prodCount === 1 ? 30 : prodCount <= 3 ? 20 : prodCount <= 6 ? 10 : 0;
  const diffSizeScore =
    prodDiffLines <= 50 ? 20 : prodDiffLines <= 150 ? 15 : prodDiffLines <= 400 ? 8 : 0;
  const strongSignal = signals.some(
    (s) => s === 'conventional-fix' || s === 'revert' || s === 'bug-keyword',
  );
  const signalBonus = (strongSignal ? 10 : 0) + (testFiles.length > 0 ? 5 : 0);

  return recurrenceScore + localityScore + diffSizeScore + signalBonus;
}

export interface RankOptions {
  limit: number;
  includeTestOnly?: boolean;
}

export interface RankResult {
  candidates: BugCandidate[];
  hotspots: FileHotspot[];
  matchedBugCommits: number;
}

interface QualifiedCommit {
  commit: RawCommit;
  signals: string[];
  productionFiles: string[];
  testFiles: string[];
  otherFiles: string[];
  diffStats: DiffStats;
}

function qualifyCommits(
  commits: readonly RawCommit[],
  includeTestOnly: boolean,
): {
  qualified: QualifiedCommit[];
  fileCommits: Map<string, { count: number; latestDate: string; commits: string[] }>;
  moduleCounts: Map<string, number>;
} {
  const qualified: QualifiedCommit[] = [];
  const fileCommits = new Map<string, { count: number; latestDate: string; commits: string[] }>();
  const moduleCounts = new Map<string, number>();

  for (const commit of commits) {
    const signals = detectBugSignals(commit.subject, commit.body);
    if (signals.length === 0) continue;

    const productionFiles: string[] = [];
    const testFiles: string[] = [];
    const otherFiles: string[] = [];
    let insertions = 0;
    let deletions = 0;
    let prodLines = 0;

    for (const file of commit.files) {
      const norm = normalizePosixPath(file.path);
      const cat = classifyPath(norm);
      insertions += file.insertions;
      deletions += file.deletions;
      if (cat === 'production') {
        productionFiles.push(norm);
        prodLines += file.insertions + file.deletions;
      } else if (cat === 'test') {
        testFiles.push(norm);
      } else {
        otherFiles.push(norm);
      }
    }

    if (productionFiles.length === 0 && (!includeTestOnly || testFiles.length === 0)) {
      continue;
    }

    qualified.push({
      commit,
      signals,
      productionFiles,
      testFiles,
      otherFiles,
      diffStats: {
        insertions,
        deletions,
        totalLines: insertions + deletions,
        prodLines,
        filesChanged: commit.files.length,
      },
    });

    const seenModules = new Set<string>();
    for (const f of productionFiles) {
      const entry = fileCommits.get(f) ?? { count: 0, latestDate: commit.date, commits: [] };
      entry.count += 1;
      if (isNewerDate(commit.date, entry.latestDate)) entry.latestDate = commit.date;
      entry.commits.push(commit.sha.slice(0, 10));
      fileCommits.set(f, entry);
      seenModules.add(parentModule(f));
    }
    for (const mod of seenModules) {
      moduleCounts.set(mod, (moduleCounts.get(mod) ?? 0) + 1);
    }
  }

  return { qualified, fileCommits, moduleCounts };
}

export function rankBugCommits(commits: readonly RawCommit[], options: RankOptions): RankResult {
  const { qualified, fileCommits, moduleCounts } = qualifyCommits(
    commits,
    Boolean(options.includeTestOnly),
  );

  const scored: BugCandidate[] = qualified.map((item) => {
    const fileBugCounts: Record<string, number> = {};
    let maxFileBugFixes = 0;
    let hotspotFile = item.productionFiles[0] ?? item.testFiles[0] ?? '';
    let modSum = 0;

    for (const f of item.productionFiles) {
      const cnt = fileCommits.get(f)?.count ?? 1;
      fileBugCounts[f] = cnt;
      if (cnt > maxFileBugFixes) {
        maxFileBugFixes = cnt;
        hotspotFile = f;
      }
      modSum += moduleCounts.get(parentModule(f)) ?? 1;
    }

    const avgModuleRecurrence =
      item.productionFiles.length > 0 ? modSum / item.productionFiles.length : 0;

    const score = scoreCandidate(
      item.productionFiles,
      item.testFiles,
      item.diffStats.prodLines,
      item.signals,
      maxFileBugFixes,
      avgModuleRecurrence,
    );

    return {
      sha: item.commit.sha,
      shortSha: item.commit.sha.slice(0, 10),
      date: item.commit.date,
      subject: item.commit.subject,
      signals: item.signals,
      productionFiles: item.productionFiles,
      testFiles: item.testFiles,
      otherFiles: item.otherFiles,
      diffStats: item.diffStats,
      recurrence: { maxFileBugFixes, hotspotFile, fileBugCounts },
      score,
    };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.recurrence.maxFileBugFixes !== a.recurrence.maxFileBugFixes) {
      return b.recurrence.maxFileBugFixes - a.recurrence.maxFileBugFixes;
    }
    const dateCmp = compareIsoDatesDesc(a.date, b.date);
    if (dateCmp !== 0) return dateCmp;
    return a.sha.localeCompare(b.sha);
  });

  const hotspots: FileHotspot[] = [...fileCommits.entries()]
    .map(([file, info]) => ({
      file,
      bugFixCount: info.count,
      latestDate: info.latestDate,
      commits: info.commits,
    }))
    .sort((a, b) => {
      if (b.bugFixCount !== a.bugFixCount) return b.bugFixCount - a.bugFixCount;
      const dateCmp = compareIsoDatesDesc(a.latestDate, b.latestDate);
      if (dateCmp !== 0) return dateCmp;
      return a.file.localeCompare(b.file);
    });

  return {
    candidates: scored.slice(0, options.limit),
    hotspots: hotspots.slice(0, Math.max(options.limit, 15)),
    matchedBugCommits: scored.length,
  };
}
