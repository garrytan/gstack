import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteSync } from '../fs-atomic';
import { assertOwnedPath, assertSafeReportRoot } from '../safe-report-root';
import {
  diffNumstatAndRaw,
  listMergeBases,
  revParseOptional,
  runGit,
  symbolicRefShort,
} from './git';
import { forEachTextBlobBounded } from './name-deps';
import { PORT_SCHEMA_VERSION, PortError, type GitDiffEntry, type PortConfig } from './types';

export interface InitConfigResult {
  config_path: string;
  config: PortConfig;
  evidence: Array<{ field: string; value: unknown; evidence: string }>;
}

const LOCKFILE_BASE_RE = /^(?:Cargo\.lock|bun\.lockb?|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|poetry\.lock|uv\.lock|go\.sum)$/i;
const DOC_EXT_RE = /\.(?:md|mdx|rst)$/i;
const TEST_ROOT_RE = /^(?:tests?|__tests__|spec)$/i;
const DATA_EXT_RE = /\.(?:json|txt|md|ya?ml|toml|lock|snap|bin)$/i;
const PRIMARY_CODE_DIR_RE =
  /^(?:src|rust|lib|packages|crates|apps|app|pkg|cmd|internal|core|engine|bin|services|modules)\/\*\*$/i;
const SCRIPT_DIR_RE = /^scripts\/\*\*$/i;

function stripRemotePrefix(ref: string): string {
  return ref
    .replace(/^refs\/remotes\/[^/]+\//, '')
    .replace(/^refs\/heads\//, '')
    .replace(/^origin\//, '');
}

export function resolveRefWithOriginFallback(
  repoRoot: string,
  ref: string,
): { oid: string; resolvedRef: string } | null {
  const direct = revParseOptional(repoRoot, ref);
  if (direct) return { oid: direct, resolvedRef: ref };
  if (!ref.startsWith('refs/') && !ref.startsWith('origin/') && !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(ref)) {
    const remote = `origin/${ref}`;
    const remoteOid = revParseOptional(repoRoot, remote);
    if (remoteOid) return { oid: remoteOid, resolvedRef: remote };
  }
  return null;
}

function isDocPath(filePath: string): boolean {
  if (DOC_EXT_RE.test(filePath)) return true;
  return /(?:^|\/)docs?\//i.test(filePath);
}

function isFixtureOrLockPath(filePath: string): boolean {
  if (/(?:^|\/)(?:__)?fixtures?(?:__)?\//i.test(filePath)) return true;
  return LOCKFILE_BASE_RE.test(path.posix.basename(filePath));
}

function classifyTestPath(
  filePath: string,
  segs: readonly string[],
  testGlobs: Set<string>,
  ciTestHits: Set<string>,
): boolean {
  const top = segs[0]!;
  const inTopTestRoot = TEST_ROOT_RE.test(top);
  const inNestedTests = /(?:^|\/)__tests__\//i.test(filePath) || (segs.length >= 3 && /(?:^|\/)tests\//i.test(filePath));
  const isNamedTest = /\.test\.|_test\.|\.spec\.|(?:^|\/)test_[^/]+\./i.test(filePath);
  if (!inTopTestRoot && !inNestedTests && !isNamedTest) return false;

  if (inTopTestRoot) testGlobs.add(top + '/**');
  if (/(?:^|\/)__tests__\//i.test(filePath)) testGlobs.add('**/__tests__/**');
  if (!inTopTestRoot && /(?:^|\/)tests\//i.test(filePath)) testGlobs.add(top + '/**/tests/**');
  if (/\.test\./i.test(filePath)) testGlobs.add('**/*.test.*');
  else if (/\.spec\./i.test(filePath)) testGlobs.add('**/*.spec.*');
  else if (/_test\./i.test(filePath)) testGlobs.add('**/*_test.*');
  else if (/(?:^|\/)test_[^/]+\./i.test(filePath)) testGlobs.add('**/test_*.*');

  const isData = /(?:^|\/)fixtures?\//i.test(filePath) || DATA_EXT_RE.test(filePath);
  if (!isData) {
    const ext = path.posix.extname(filePath);
    let pat: string | null = null;
    if (/\.test\./i.test(filePath)) pat = '**/*.test.*';
    else if (/\.spec\./i.test(filePath)) pat = '**/*.spec.*';
    else if (/_test\./i.test(filePath)) pat = '**/*_test.*';
    else if (/(?:^|\/)test_[^/]+\./i.test(filePath)) pat = '**/test_*.*';
    else if (/(?:^|\/)__tests__\//i.test(filePath)) pat = '**/__tests__/**/*' + ext;
    else if (/\.rs$/i.test(filePath) && (inTopTestRoot || /(?:^|\/)tests\//i.test(filePath))) {
      pat = inTopTestRoot ? '**/*.rs' : '**/tests/**/*.rs';
    }
    if (pat) ciTestHits.add(top + '/' + pat);
  }
  return true;
}

const TS_JS_TEST_EXT_RE = /\.(?:[cm]?[tj]s|[tj]sx)$/i;
const RELATIVE_IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"](\.{1,2}\/[^'"\n]+)['"]/g;

/** Top-level directories (as `dir/**`) that changed tests import by relative path. */
function topDirsImportedByTests(safeRoot: string, tests: readonly GitDiffEntry[], candidates: ReadonlySet<string>): Map<string, number> {
  const hits = new Map<string, number>();
  if (candidates.size === 0) return hits;
  const pathsByOid = new Map<string, string[]>();
  for (const t of tests) pathsByOid.set(t.newOid, [...(pathsByOid.get(t.newOid) ?? []), t.path]);
  forEachTextBlobBounded(safeRoot, [...pathsByOid.keys()], undefined, (oid, text) => {
    for (const testPath of pathsByOid.get(oid) ?? []) {
      const seen = new Set<string>();
      for (const m of text.matchAll(RELATIVE_IMPORT_RE)) {
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(testPath), m[1]!));
        const glob = resolved.split('/')[0]! + '/**';
        if (candidates.has(glob) && !seen.has(glob)) {
          seen.add(glob);
          hits.set(glob, (hits.get(glob) ?? 0) + 1);
        }
      }
    }
  });
  return hits;
}

function detectPathsFromDiff(
  safeRoot: string,
  baseBranch: string,
  trunkBranch: string,
  evidence: InitConfigResult['evidence'],
): { portPaths: string[]; testGlobs?: string[]; ciParityGlobs?: string[] } {
  const baseRes = resolveRefWithOriginFallback(safeRoot, baseBranch);
  const trunkRes = resolveRefWithOriginFallback(safeRoot, trunkBranch);
  if (!baseRes || !trunkRes) {
    throw new PortError('PORT_USAGE', '--detect requires resolvable base/trunk refs or explicit --port-path');
  }
  const mb = listMergeBases(safeRoot, baseRes.oid, trunkRes.oid)[0] ?? baseRes.oid;
  const diff = diffNumstatAndRaw(safeRoot, mb, trunkRes.oid);
  const dirTotals = new Map<string, number>();
  let totalAdded = 0;
  const testGlobs = new Set<string>();
  const ciTestHits = new Set<string>();
  const changedTests: GitDiffEntry[] = [];

  for (const d of diff) {
    if (d.binary || d.added <= 0) continue;
    const segs = d.path.split('/');
    if (segs.length < 2) continue;
    if (classifyTestPath(d.path, segs, testGlobs, ciTestHits)) {
      if (TS_JS_TEST_EXT_RE.test(d.path) && !d.symlink) changedTests.push(d);
      continue;
    }
    if (segs[0]!.startsWith('.') || isDocPath(d.path) || isFixtureOrLockPath(d.path)) continue;
    const key = segs[0]! + '/**';
    dirTotals.set(key, (dirTotals.get(key) ?? 0) + d.added);
    totalAdded += d.added;
  }

  if (totalAdded === 0 || dirTotals.size === 0) {
    throw new PortError(
      'PORT_USAGE',
      '--detect found no dominant added directory in ' + baseRes.resolvedRef + '...' + trunkRes.resolvedRef + '; pass --port-path <glob>',
    );
  }

  const rawRanked = [...dirTotals.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const hasPrimaryCodeDir = rawRanked.some(([glob]) => PRIMARY_CODE_DIR_RE.test(glob));
  const ranked = hasPrimaryCodeDir ? rawRanked.filter(([glob]) => !SCRIPT_DIR_RE.test(glob)) : rawRanked;
  const effectiveTotal = ranked.reduce((sum, [, lines]) => sum + lines, 0);
  const selected = ranked.filter(
    ([, lines], idx) => idx === 0 || lines >= 100 || (effectiveTotal > 0 && lines / effectiveTotal >= 0.03),
  );
  const leftOut = new Map(rawRanked.filter((entry) => !selected.includes(entry)));
  const importedByTests = topDirsImportedByTests(safeRoot, changedTests, new Set(leftOut.keys()));
  for (const entry of rawRanked) if (importedByTests.has(entry[0])) selected.push(entry);
  const portPaths = selected.map(([glob]) => glob);
  if (importedByTests.size > 0) {
    evidence.push({
      field: 'paths.port_paths (added)',
      value: [...importedByTests.keys()].sort(),
      evidence:
        'changed tests import these directories: ' +
        [...importedByTests.entries()].sort().map(([g, n]) => g + ' (' + n + ' test file' + (n === 1 ? '' : 's') + ')').join(', '),
    });
  }
  const stillLeftOut = [...leftOut.entries()].filter(([glob]) => !importedByTests.has(glob));
  if (stillLeftOut.length > 0) {
    evidence.push({
      field: 'paths.port_paths (left out)',
      value: stillLeftOut.map(([glob]) => glob),
      evidence:
        'WARNING: changed code directories outside the detected scope: ' +
        stillLeftOut.map(([g, n]) => g + ' (+' + n + ')').join(', ') +
        '; add --port-path <glob> if slices need them',
    });
  }
  evidence.push({
    field: 'paths.port_paths',
    value: portPaths,
    evidence:
      'git diff ' +
      mb.slice(0, 8) +
      '..' +
      trunkRes.oid.slice(0, 8) +
      ' (' +
      baseRes.resolvedRef +
      '..' +
      trunkRes.resolvedRef +
      ') additions: ' +
      selected.map(([g, n]) => g + ' (+' + n + ')').join(', '),
  });

  const sortedTestGlobs = testGlobs.size > 0 ? [...testGlobs].sort() : undefined;
  if (sortedTestGlobs) {
    evidence.push({
      field: 'paths.test_globs',
      value: sortedTestGlobs,
      evidence: 'detected test patterns in diff: ' + sortedTestGlobs.join(', '),
    });
  }

  let ciParityGlobs: string[] | undefined;
  const wfDir = path.join(safeRoot, '.github', 'workflows');
  if (ciTestHits.size > 0 && fs.existsSync(wfDir)) {
    ciParityGlobs = [...ciTestHits].sort();
    evidence.push({
      field: 'ci_parity.globs',
      value: ciParityGlobs,
      evidence: '.github/workflows present and added test paths matched ' + ciParityGlobs.join(', '),
    });
  }
  return { portPaths, testGlobs: sortedTestGlobs, ciParityGlobs };
}

export function initPortConfig(
  repoRoot: string,
  opts: {
    detect?: boolean;
    base?: string;
    trunk?: string;
    portPaths?: string[];
    force?: boolean;
  } = {},
): InitConfigResult {
  const safeRoot = (() => {
    try {
      return assertSafeReportRoot(repoRoot);
    } catch (err) {
      throw new PortError('PORT_UNSAFE_PATH', (err as Error).message);
    }
  })();
  const dir = path.join(safeRoot, '.gstack');
  const dest = path.join(dir, 'port.json');
  try {
    if (fs.existsSync(dir)) assertOwnedPath(safeRoot, dir);
    else fs.mkdirSync(dir, { recursive: true });
    assertOwnedPath(safeRoot, dest);
  } catch (err) {
    throw new PortError('PORT_UNSAFE_PATH', (err as Error).message);
  }
  if (fs.existsSync(dest) && !opts.force) {
    throw new PortError('PORT_CONFIG_INVALID', '.gstack/port.json already exists (pass --force to overwrite)');
  }

  const evidence: InitConfigResult['evidence'] = [];
  let baseBranch = opts.base;
  if (baseBranch) {
    evidence.push({ field: 'base_branch', value: baseBranch, evidence: 'explicit --base flag' });
  } else {
    const originHead = runGit(safeRoot, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { timeout: 10_000 });
    if (originHead.ok && originHead.stdout.trim()) {
      baseBranch = stripRemotePrefix(originHead.stdout.trim());
      evidence.push({ field: 'base_branch', value: baseBranch, evidence: 'origin/HEAD -> ' + originHead.stdout.trim() });
    } else if (resolveRefWithOriginFallback(safeRoot, 'main')) {
      baseBranch = 'main';
      evidence.push({ field: 'base_branch', value: 'main', evidence: 'branch main (or origin/main) exists' });
    } else if (resolveRefWithOriginFallback(safeRoot, 'master')) {
      baseBranch = 'master';
      evidence.push({ field: 'base_branch', value: 'master', evidence: 'branch master (or origin/master) exists' });
    } else {
      throw new PortError('PORT_BASE_REF_MISSING', 'pass --base <branch> to initialize .gstack/port.json');
    }
  }

  const trunkBranch = opts.trunk ?? symbolicRefShort(safeRoot, 'HEAD') ?? 'port/main';
  evidence.push({
    field: 'trunk_branch',
    value: trunkBranch,
    evidence: opts.trunk ? 'explicit --trunk flag' : 'current checked-out branch HEAD',
  });

  let portPaths = opts.portPaths && opts.portPaths.length > 0 ? [...opts.portPaths] : [];
  let testGlobs: string[] | undefined;
  let ciParityGlobs: string[] | undefined;

  if (portPaths.length > 0) {
    evidence.push({ field: 'paths.port_paths', value: portPaths, evidence: 'explicit --port-path flag(s)' });
  } else if (opts.detect) {
    const detected = detectPathsFromDiff(safeRoot, baseBranch, trunkBranch, evidence);
    portPaths = detected.portPaths;
    testGlobs = detected.testGlobs;
    ciParityGlobs = detected.ciParityGlobs;
  } else {
    throw new PortError('PORT_USAGE', 'pass --detect or at least one --port-path <glob> to generate .gstack/port.json');
  }

  const starter: PortConfig = {
    schema_version: PORT_SCHEMA_VERSION,
    base_branch: baseBranch,
    trunk_branch: trunkBranch,
    paths: {
      port_paths: portPaths,
      ...(testGlobs ? { test_globs: testGlobs } : {}),
    },
    ...(ciParityGlobs ? { ci_parity: { globs: ciParityGlobs, require_per_slice: true } } : {}),
  };

  try {
    atomicWriteSync(dest, JSON.stringify(starter, null, 2) + '\n', { noReplace: !opts.force });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
      throw new PortError('PORT_CONFIG_INVALID', '.gstack/port.json already exists (pass --force to overwrite)');
    }
    throw err;
  }
  return { config_path: dest, config: starter, evidence };
}
