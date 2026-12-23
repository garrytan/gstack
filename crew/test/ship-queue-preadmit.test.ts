import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { bunIsolationArgs } from '../../lib/bun-isolation';
import {
  formatPreadmitReport,
  MERGE_TREE_CONFIG_ENTRIES,
  normalizeHexSha,
  normalizeManifestDirs,
  parseCandidateSpec,
  parseMergeTreeOutput,
  preadmitCandidate,
  preadmitCandidates,
  resolveGitCommitRef,
  resolveGitRepoRoot,
} from '../lib/ship-queue-preadmit';

const ROOT = path.resolve(import.meta.dir, '../..');
const CLI_PATH = path.join(ROOT, 'crew', 'bin', 'gstack-ship-preadmit');
const CLEANUP_DIRS: string[] = [];

function makeTempDir(prefix = 'gstack-preadmit-detect-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  CLEANUP_DIRS.push(dir);
  return dir;
}

function restoreWritableRecursive(target: string): void {
  if (process.platform === 'win32') return;
  let st: fs.Stats;
  try { st = fs.lstatSync(target); } catch { return; }
  if (st.isSymbolicLink()) return;
  try { fs.chmodSync(target, st.isDirectory() ? 0o700 : 0o600); } catch { /* best effort */ }
  if (st.isDirectory()) {
    for (const name of fs.readdirSync(target)) restoreWritableRecursive(path.join(target, name));
  }
}

afterEach(() => {
  while (CLEANUP_DIRS.length > 0) {
    const dir = CLEANUP_DIRS.pop()!;
    restoreWritableRecursive(dir);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR']) {
    delete cleanEnv[k];
  }
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...cleanEnv,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'author@example.invalid',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'author@example.invalid',
      ...(env ?? {}),
    },
  });
  if (r.status !== 0 || r.error) {
    throw new Error(`git ${args.join(' ')} failed (${r.status}): ${r.stderr || r.error?.message || r.stdout}`);
  }
  return (r.stdout ?? '').trim();
}

function writeFile(repo: string, rel: string, content: string | Buffer): void {
  const full = path.join(repo, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function commitFiles(repo: string, files: Record<string, string | Buffer>, msg: string): string {
  for (const [rel, content] of Object.entries(files)) writeFile(repo, rel, content);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', msg]);
  return git(repo, ['rev-parse', 'HEAD']);
}

function initFixtureRepo(): { repo: string; base0: string } {
  const repo = makeTempDir('gstack-preadmit-repo-');
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  const base0 = commitFiles(repo, {
    'package.json': JSON.stringify({
      name: 'fixture',
      version: '1.0.0',
      dependencies: { alpha: '^1.0.0', beta: '^2.0.0' },
      scripts: { test: 'echo ok' },
    }, null, 2) + '\n',
    'bun.lock': 'lock-v1\nalpha@1.0.0\nbeta@2.0.0\n',
    'src/app.ts': 'export const app = "v1";\n',
    'src/shared.ts': 'export const shared = 1;\n',
  }, 'initial commit');
  return { repo, base0 };
}

function snapshotDirHashes(root: string): Map<string, string> {
  const map = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (entry.isSymbolicLink()) map.set(rel, `link:${fs.readlinkSync(full)}`);
      else if (entry.isDirectory()) { map.set(rel, 'dir'); walk(full); }
      else if (entry.isFile()) map.set(rel, crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'));
    }
  };
  walk(root);
  return map;
}

function runCli(args: string[], cwd: string) {
  return spawnSync(process.execPath, [...bunIsolationArgs(), CLI_PATH, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

describe('ship-queue-preadmit detect-only conflict and drift probing', () => {
  test('classifies clean_current, mechanical_clean, and semantic_conflict accurately in one batch', () => {
    const { repo, base0 } = initFixtureRepo();

    // Candidate 1: behind main on disjoint file -> mechanical_clean
    git(repo, ['checkout', '-q', '-b', 'feat-clean', base0]);
    const cleanHead = commitFiles(repo, { 'src/feature-a.ts': 'export const a = 1;\n' }, 'add feature a');

    // Candidate 2: behind main with overlapping edit -> semantic_conflict
    git(repo, ['checkout', '-q', '-b', 'feat-conflict', base0]);
    const conflictHead = commitFiles(repo, { 'src/shared.ts': 'export const shared = 42;\n' }, 'edit shared on branch');

    // Advance main on src/shared.ts and unrelated docs
    git(repo, ['checkout', '-q', 'main']);
    const base1 = commitFiles(repo, {
      'src/shared.ts': 'export const shared = 99;\n',
      'README.md': '# updated\n',
    }, 'advance main');

    // Candidate 3: up to date with main (even when adding its own dependency) -> clean_current
    git(repo, ['checkout', '-q', '-b', 'feat-current', base1]);
    const currentHead = commitFiles(repo, {
      'package.json': JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        dependencies: { alpha: '^1.0.0', beta: '^2.0.0', gamma: '^3.0.0' },
        scripts: { test: 'echo ok' },
      }, null, 2) + '\n',
      'bun.lock': 'lock-v1\nalpha@1.0.0\nbeta@2.0.0\ngamma@3.0.0\n',
      'src/current.ts': 'export const current = true;\n',
    }, 'up-to-date feature with new dep');

    const report = preadmitCandidates({
      repoRoot: repo,
      baseRef: 'main',
      candidates: [
        { id: 'pr#101', pr: 101, owner: 'alice', headSha: currentHead, headRef: 'feat-current' },
        { id: 'pr#102', pr: 102, owner: 'bob', headSha: cleanHead, headRef: 'feat-clean' },
        { id: 'pr#103', pr: 103, owner: 'carol', headSha: conflictHead, headRef: 'feat-conflict' },
      ],
    });

    expect(report.mode).toBe('detect');
    expect(report.base_sha).toBe(base1);
    expect(report.all_admissible).toBe(false);
    expect(report.summary).toEqual({
      total: 3,
      admissible: 2,
      clean_current: 1,
      mechanical_clean: 1,
      semantic_conflict: 1,
      dependency_drift: 0,
      head_moved: 0,
      base_moved: 0,
      probe_error: 0,
      invalid_input: 0,
      route_to_owner: 1,
    });

    const [rCurrent, rClean, rConflict] = report.candidates;
    expect(rCurrent!.verdict).toBe('clean_current');
    expect(rCurrent!.admissible).toBe(true);
    expect(rCurrent!.needs_merged_verification).toBe(false);
    expect(rCurrent!.behind_count).toBe(0);
    expect(rCurrent!.ahead_count).toBe(1);
    expect(rCurrent!.drifted_manifests).toEqual([]);

    expect(rClean!.verdict).toBe('mechanical_clean');
    expect(rClean!.admissible).toBe(true);
    expect(rClean!.needs_merged_verification).toBe(true);
    expect(rClean!.behind_count).toBe(1);
    expect(rClean!.ahead_count).toBe(1);
    expect(rClean!.merged_tree_sha).toMatch(/^[0-9a-f]{40}$/);
    expect(rClean!.merged_tree_sha).not.toBe(rClean!.head_tree_sha);
    expect(rClean!.owner_handoff).toBeNull();

    expect(rConflict!.verdict).toBe('semantic_conflict');
    expect(rConflict!.admissible).toBe(false);
    expect(rConflict!.needs_merged_verification).toBe(false);
    expect(rConflict!.route_to_owner).toBe(true);
    expect(rConflict!.merged_tree_sha).toBeNull();
    expect(rConflict!.conflicting_files).toEqual(['src/shared.ts']);
    expect(rConflict!.owner_handoff?.reason).toBe('semantic_conflict');
    expect(rConflict!.owner_handoff?.merged_tree_sha).toBeNull();
    expect(rConflict!.owner_handoff?.owner).toBe('carol');
    expect(rConflict!.owner_handoff?.conflicting_files).toEqual(['src/shared.ts']);
  });

  test('detects base-side and dual-side dependency drift while ignoring non-dep package.json fields and text CRLF', () => {
    const { repo, base0 } = initFixtureRepo();

    // Branch A: does not touch deps
    git(repo, ['checkout', '-q', '-b', 'feat-no-dep', base0]);
    const noDepHead = commitFiles(repo, { 'src/a.ts': 'export const a = 1;\n' }, 'feature without dep edits');

    // Branch B: adds its own dep cleanly on a non-overlapping line
    git(repo, ['checkout', '-q', '-b', 'feat-adds-dep', base0]);
    const addDepHead = commitFiles(repo, {
      'package.json': JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        dependencies: { alpha: '^1.0.0', beta: '^2.0.0', zeta: '^1.0.0' },
        scripts: { test: 'echo ok' },
      }, null, 2) + '\n',
      'bun.lock': 'lock-v1\nalpha@1.0.0\nbeta@2.0.0\n\n\n# tail\nzeta@1.0.0\n',
    }, 'candidate adds zeta');

    // Main step 1: only bumps version, reorders dependency keys, and converts bun.lock to CRLF -> NO drift
    git(repo, ['checkout', '-q', 'main']);
    const baseVersionOnly = commitFiles(repo, {
      'package.json': JSON.stringify({
        name: 'fixture',
        version: '1.0.1',
        dependencies: { beta: '^2.0.0', alpha: '^1.0.0' },
        scripts: { test: 'echo v2' },
      }, null, 2) + '\n',
      'bun.lock': 'lock-v1\r\nalpha@1.0.0\r\nbeta@2.0.0\r\n',
      'test/fixtures/sample/package.json': JSON.stringify({ name: 'sample', dependencies: { bogus: '^9.0.0' } }) + '\n',
    }, 'bump version and CRLF only plus fixture package.json');

    const resVersionOnly = preadmitCandidate({
      repoRoot: repo,
      baseSha: baseVersionOnly,
      candidate: { id: 'no-dep', headSha: noDepHead },
    });
    expect(resVersionOnly.verdict).toBe('mechanical_clean');
    expect(resVersionOnly.admissible).toBe(true);
    expect(resVersionOnly.drifted_manifests).toEqual([]);

    // Candidate that adds deps while base only touched unrelated code -> NOT drifted
    git(repo, ['checkout', '-q', '-b', 'main-unrelated', base0]);
    const baseUnrelated = commitFiles(repo, { 'docs/note.md': 'unrelated doc\n' }, 'unrelated main edit');
    const resCandidateOnlyDep = preadmitCandidate({
      repoRoot: repo,
      baseSha: baseUnrelated,
      candidate: { id: 'add-dep', headSha: addDepHead },
    });
    expect(resCandidateOnlyDep.verdict).toBe('mechanical_clean');
    expect(resCandidateOnlyDep.drifted_manifests).toEqual([]);

    // Main step 2: base upgrades alpha dependency + bun.lock (non-overlapping with zeta at tail)
    git(repo, ['checkout', '-q', 'main']);
    const baseDepUpgrade = commitFiles(repo, {
      'package.json': JSON.stringify({
        name: 'fixture',
        version: '1.0.2',
        dependencies: { alpha: '^1.5.0', beta: '^2.0.0' },
        scripts: { test: 'echo v2' },
      }, null, 2) + '\n',
      'bun.lock': 'lock-v2\nalpha@1.5.0\nbeta@2.0.0\n',
    }, 'upgrade alpha on main');

    const resBaseDrift = preadmitCandidate({
      repoRoot: repo,
      baseSha: baseDepUpgrade,
      candidate: { id: 'no-dep', owner: 'alice', headSha: noDepHead },
    });
    expect(resBaseDrift.verdict).toBe('dependency_drift');
    expect(resBaseDrift.admissible).toBe(false);
    expect(resBaseDrift.route_to_owner).toBe(true);
    expect(resBaseDrift.drifted_manifests).toEqual(['bun.lock', 'package.json']);
    expect(resBaseDrift.owner_handoff?.reason).toBe('dependency_drift');
    expect(resBaseDrift.owner_handoff?.drifted_manifests).toEqual(['bun.lock', 'package.json']);

    // Dual-side clean 3-way merge of both package.json and bun.lock on non-overlapping lines -> STILL caught as dependency_drift
    git(repo, ['checkout', '-q', '-b', 'dual-anchor', base0]);
    const dualAnchor = commitFiles(repo, {
      'package.json': [
        '{',
        '  "name": "fixture",',
        '  "dependencies": {',
        '    "alpha": "^1.0.0"',
        '  },',
        '  "scripts": {',
        '    "a": "1",',
        '    "b": "2",',
        '    "c": "3",',
        '    "d": "4"',
        '  },',
        '  "devDependencies": {',
        '    "dev-a": "^1.0.0"',
        '  }',
        '}',
        '',
      ].join('\n'),
      'bun.lock': ['# header', 'alpha@1.0.0', 'pad-1', 'pad-2', 'pad-3', 'pad-4', 'dev-a@1.0.0', ''].join('\n'),
    }, 'dual anchor');
    git(repo, ['checkout', '-q', '-b', 'dual-base', dualAnchor]);
    const dualBase = commitFiles(repo, {
      'package.json': [
        '{',
        '  "name": "fixture",',
        '  "dependencies": {',
        '    "alpha": "^1.9.0"',
        '  },',
        '  "scripts": {',
        '    "a": "1",',
        '    "b": "2",',
        '    "c": "3",',
        '    "d": "4"',
        '  },',
        '  "devDependencies": {',
        '    "dev-a": "^1.0.0"',
        '  }',
        '}',
        '',
      ].join('\n'),
      'bun.lock': ['# header', 'alpha@1.9.0', 'pad-1', 'pad-2', 'pad-3', 'pad-4', 'dev-a@1.0.0', ''].join('\n'),
    }, 'base upgrades alpha');
    git(repo, ['checkout', '-q', '-b', 'dual-head', dualAnchor]);
    const dualHead = commitFiles(repo, {
      'package.json': [
        '{',
        '  "name": "fixture",',
        '  "dependencies": {',
        '    "alpha": "^1.0.0"',
        '  },',
        '  "scripts": {',
        '    "a": "1",',
        '    "b": "2",',
        '    "c": "3",',
        '    "d": "4"',
        '  },',
        '  "devDependencies": {',
        '    "dev-a": "^1.0.0",',
        '    "dev-b": "^2.0.0"',
        '  }',
        '}',
        '',
      ].join('\n'),
      'bun.lock': ['# header', 'alpha@1.0.0', 'pad-1', 'pad-2', 'pad-3', 'pad-4', 'dev-a@1.0.0', 'dev-b@2.0.0', ''].join('\n'),
    }, 'head adds dev-b');
    const resDual = preadmitCandidate({ repoRoot: repo, baseSha: dualBase, candidate: { id: 'dual', headSha: dualHead } });
    expect(resDual.merge_classification).toBe('mechanical_clean');
    expect(resDual.verdict).toBe('dependency_drift');
    expect(resDual.route_to_owner).toBe(true);
    expect(resDual.drifted_manifests).toEqual(['bun.lock', 'package.json']);
  });

  test('detects binary lockfile byte changes, non-regular manifests, and nested manifestDirs', () => {
    const { repo, base0 } = initFixtureRepo();
    git(repo, ['checkout', '-q', 'main']);
    const baseWithBin = commitFiles(repo, {
      'bun.lockb': Buffer.from([0x01, 0x0d, 0x0a, 0x02]),
      'lib/sub/package.json': JSON.stringify({ name: 'sub', dependencies: { subdep: '^1.0.0' } }) + '\n',
    }, 'add binary lockfile and nested package');

    git(repo, ['checkout', '-q', '-b', 'feat-sub', baseWithBin]);
    const featHead = commitFiles(repo, { 'src/x.ts': 'export const x = 1;\n' }, 'feature change');

    // Unchanged binary lockfile OID -> no drift; 0x0d 0x0a -> 0x0a OID change short-circuits as dependency_drift
    git(repo, ['checkout', '-q', 'main']);
    const baseBinUnchanged = commitFiles(repo, { 'docs/bin-noop.md': 'ok\n' }, 'unrelated change with identical bun.lockb');
    const binUnchangedRes = preadmitCandidate({ repoRoot: repo, baseSha: baseBinUnchanged, candidate: { id: 'bin-same', headSha: featHead } });
    expect(binUnchangedRes.verdict).toBe('mechanical_clean');
    expect(binUnchangedRes.drifted_manifests).toEqual([]);
    const baseBinChanged = commitFiles(repo, { 'bun.lockb': Buffer.from([0x01, 0x0a, 0x02]) }, 'change binary lockfile byte');
    const binRes = preadmitCandidate({ repoRoot: repo, baseSha: baseBinChanged, candidate: { id: 'bin', headSha: featHead } });
    expect(binRes.verdict).toBe('dependency_drift');
    expect(binRes.drifted_manifests).toEqual(['bun.lockb']);

    // Nested manifestDir drift is detected only when configured
    git(repo, ['checkout', '-q', '-b', 'main-sub-drift', baseWithBin]);
    const baseSubChanged = commitFiles(repo, {
      'lib/sub/package.json': JSON.stringify({ name: 'sub', dependencies: { subdep: '^2.0.0' } }) + '\n',
    }, 'upgrade nested subdep');
    const rootOnlyRes = preadmitCandidate({ repoRoot: repo, baseSha: baseSubChanged, candidate: { id: 'sub', headSha: featHead } });
    expect(rootOnlyRes.verdict).toBe('mechanical_clean');
    const nestedRes = preadmitCandidate({
      repoRoot: repo,
      baseSha: baseSubChanged,
      manifestDirs: ['.', 'lib/sub'],
      candidate: { id: 'sub', headSha: featHead },
    });
    expect(nestedRes.verdict).toBe('dependency_drift');
    expect(nestedRes.drifted_manifests).toEqual(['lib/sub/package.json']);

    // Directory masquerading as package.json or invalid JSON fails closed as dependency_drift
    git(repo, ['checkout', '-q', '-b', 'main-bad-json', baseWithBin]);
    const baseBadJson = commitFiles(repo, { 'package.json': '{ invalid json' }, 'corrupt package.json on base');
    const badJsonRes = preadmitCandidate({ repoRoot: repo, baseSha: baseBadJson, candidate: { id: 'bad', headSha: featHead } });
    expect(badJsonRes.verdict).toBe('dependency_drift');
    expect(badJsonRes.drifted_manifests).toEqual(['package.json']);

    git(repo, ['checkout', '-q', '-b', 'main-dir-manifest', baseWithBin]);
    fs.rmSync(path.join(repo, 'bun.lock'));
    const baseDirLock = commitFiles(repo, { 'bun.lock/nested.txt': 'not a file\n' }, 'replace bun.lock with directory');
    const dirLockRes = preadmitCandidate({ repoRoot: repo, baseSha: baseDirLock, candidate: { id: 'dirlock', headSha: featHead } });
    expect(dirLockRes.verdict).toBe('dependency_drift');
    expect(dirLockRes.drifted_manifests).toEqual(['bun.lock']);

    // Symlink (mode 120000) replacing package.json fails closed as dependency_drift (portable across Windows/POSIX via cacheinfo)
    git(repo, ['checkout', '-q', '-b', 'main-symlink-manifest', baseWithBin]);
    writeFile(repo, '.tmp-link-target', '/etc/passwd');
    const targetBlob = git(repo, ['hash-object', '-w', '.tmp-link-target']);
    fs.rmSync(path.join(repo, '.tmp-link-target'));
    expect(targetBlob).toMatch(/^[0-9a-f]{40}$/);
    git(repo, ['update-index', '--add', '--cacheinfo', `120000,${targetBlob},package.json`]);
    git(repo, ['commit', '-q', '-m', 'replace package.json with symlink']);
    const baseSymlinkPkg = git(repo, ['rev-parse', 'HEAD']);
    const symPkgRes = preadmitCandidate({ repoRoot: repo, baseSha: baseSymlinkPkg, candidate: { id: 'sympkg', headSha: featHead } });
    expect(symPkgRes.verdict).toBe('dependency_drift');
    expect(symPkgRes.drifted_manifests).toEqual(['package.json']);
  });

  test('revalidates base and head refs across single, multi-candidate, and simultaneous head+base moves', () => {
    const { repo, base0 } = initFixtureRepo();
    git(repo, ['checkout', '-q', '-b', 'feat-1', base0]);
    const h1 = commitFiles(repo, { 'src/f1.ts': 'export const f1 = 1;\n' }, 'feat 1');
    const h1New = commitFiles(repo, { 'src/f1.ts': 'export const f1 = 2;\n' }, 'feat 1 update');
    git(repo, ['reset', '-q', '--hard', h1]);

    git(repo, ['checkout', '-q', '-b', 'feat-2', base0]);
    const h2 = commitFiles(repo, { 'src/f2.ts': 'export const f2 = 1;\n' }, 'feat 2');
    const h2New = commitFiles(repo, { 'src/f2.ts': 'export const f2 = 2;\n' }, 'feat 2 update');
    git(repo, ['reset', '-q', '--hard', h2]);

    git(repo, ['checkout', '-q', 'main']);
    const base1 = commitFiles(repo, { 'docs/a.md': 'a\n' }, 'base 1');
    const base2 = commitFiles(repo, { 'docs/b.md': 'b\n' }, 'base 2');
    git(repo, ['reset', '-q', '--hard', base1]);

    // 1. Single-candidate final head move (verifies single-item batch revalidation)
    const singleMoved = preadmitCandidate({
      repoRoot: repo,
      baseSha: base1,
      candidate: { id: 'pr#1', headSha: h1, headRef: 'feat-1' },
      revalidate: ({ stage }) => (stage === 'final' ? { headSha: h1New } : undefined),
    });
    expect(singleMoved.verdict).toBe('head_moved');
    expect(singleMoved.admissible).toBe(false);
    expect(singleMoved.observed_head_sha).toBe(h1New);

    // 2. Last candidate in a multi-candidate batch moves at final stage
    const lastMoved = preadmitCandidates({
      repoRoot: repo,
      baseSha: base1,
      candidates: [
        { id: 'pr#1', headSha: h1, headRef: 'feat-1' },
        { id: 'pr#2', headSha: h2, headRef: 'feat-2' },
      ],
      revalidate: ({ candidate, stage }) => (stage === 'final' && candidate.id === 'pr#2' ? { headSha: h2New } : undefined),
    });
    expect(lastMoved.all_admissible).toBe(false);
    expect(lastMoved.candidates[0]!.verdict).toBe('mechanical_clean');
    expect(lastMoved.candidates[1]!.verdict).toBe('head_moved');
    expect(lastMoved.candidates[1]!.observed_head_sha).toBe(h2New);

    // 3. Simultaneous head_moved + base_moved on candidate 2 still demotes candidate 1 to base_moved
    const bothMoved = preadmitCandidates({
      repoRoot: repo,
      baseSha: base1,
      baseRef: 'main',
      candidates: [
        { id: 'pr#1', headSha: h1, headRef: 'feat-1' },
        { id: 'pr#2', headSha: h2, headRef: 'feat-2' },
      ],
      revalidate: ({ candidate, stage }) => {
        if (stage === 'pre_probe' && candidate.id === 'pr#2') {
          return { headSha: h2New, baseSha: base2 };
        }
        return undefined;
      },
    });
    expect(bothMoved.all_admissible).toBe(false);
    expect(bothMoved.candidates[0]!.verdict).toBe('base_moved');
    expect(bothMoved.candidates[0]!.admissible).toBe(false);
    expect(bothMoved.candidates[0]!.observed_base_sha).toBe(base2);
    expect(bothMoved.candidates[1]!.verdict).toBe('head_moved');
    expect(bothMoved.candidates[1]!.observed_base_sha).toBe(base2);
    expect(bothMoved.candidates[1]!.observed_head_sha).toBe(h2New);

    // 4. Pinned baseSha + already-moved baseRef immediately yields base_moved
    git(repo, ['reset', '-q', '--hard', base2]);
    const staleBase = preadmitCandidate({
      repoRoot: repo,
      baseSha: base1,
      baseRef: 'main',
      candidate: { id: 'pr#1', headSha: h1 },
    });
    expect(staleBase.verdict).toBe('base_moved');
    expect(staleBase.observed_base_sha).toBe(base2);
  });

  test('makes zero writes to repository .git even on real 3-way merges, and tolerates dirty/concurrent checkout', () => {
    const { repo, base0 } = initFixtureRepo();
    git(repo, ['checkout', '-q', '-b', 'feat-1', base0]);
    const h1 = commitFiles(repo, { 'src/f1.ts': 'export const f1 = 1;\n' }, 'feat 1');
    git(repo, ['checkout', '-q', 'main']);
    const base1 = commitFiles(repo, { 'src/main-only.ts': 'export const m = 1;\n' }, 'advance main');

    // Leave dirty working tree and unrelated concurrent ref updates in host checkout
    writeFile(repo, 'src/app.ts', 'DIRTY WORKING TREE\n');
    writeFile(repo, 'untracked-scratch.txt', 'hello\n');
    git(repo, ['update-ref', 'refs/heads/concurrent-other', base1]);

    const gitDir = path.join(repo, '.git');
    const before = snapshotDirHashes(gitDir);

    // On POSIX non-root, lock .git read-only to prove zero repository writes at the OS level
    const canLockReadOnly = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;
    const setReadOnly = (target: string) => {
      const st = fs.lstatSync(target);
      if (st.isSymbolicLink()) return;
      if (st.isDirectory()) {
        for (const name of fs.readdirSync(target)) setReadOnly(path.join(target, name));
        fs.chmodSync(target, 0o555);
      } else {
        fs.chmodSync(target, 0o444);
      }
    };
    if (canLockReadOnly) setReadOnly(gitDir);
    try {
      const res = preadmitCandidate({ repoRoot: repo, baseSha: base1, candidate: { id: 'pr#1', headSha: h1 } });
      expect(res.verdict).toBe('mechanical_clean');
      expect(res.admissible).toBe(true);
      expect(res.merged_tree_sha).toMatch(/^[0-9a-f]{40}$/);
    } finally {
      if (canLockReadOnly) restoreWritableRecursive(gitDir);
    }

    const after = snapshotDirHashes(gitDir);
    expect([...after.entries()]).toEqual([...before.entries()]);
    expect(fs.readFileSync(path.join(repo, 'src/app.ts'), 'utf8')).toBe('DIRTY WORKING TREE\n');
  });

  test('ignores hostile repo-local merge drivers, hooks, fsmonitor, and forged commit-graph', () => {
    const { repo, base0 } = initFixtureRepo();
    const sentinelDir = makeTempDir('gstack-preadmit-sentinel-');
    const sentinel = path.join(sentinelDir, 'pwned');

    git(repo, ['checkout', '-q', '-b', 'feat-driver', base0]);
    const driverHead = commitFiles(repo, {
      '.gitattributes': '* merge=evil\n',
      'src/shared.ts': 'export const shared = 2;\n',
    }, 'add merge driver attribute');

    git(repo, ['checkout', '-q', 'main']);
    const base1 = commitFiles(repo, {
      '.gitattributes': '* merge=evil\n',
      'src/shared.ts': 'export const shared = 3;\n',
    }, 'conflicting edit on main');

    // Poison repo-local .git/config with custom merge driver, fsmonitor, and hooks
    const cmd = process.platform === 'win32'
      ? `node -e "require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'hit')"`
      : `sh -c 'echo hit > "${sentinel}"'`;
    git(repo, ['config', 'merge.evil.name', 'evil']);
    git(repo, ['config', 'merge.evil.driver', cmd]);
    git(repo, ['config', 'core.fsmonitor', cmd]);
    git(repo, ['config', 'diff.external', cmd]);

    // Write a corrupt/forged objects/info/commit-graph to verify core.commitGraph=false ignores it
    const cgDir = path.join(repo, '.git', 'objects', 'info');
    fs.mkdirSync(cgDir, { recursive: true });
    fs.writeFileSync(path.join(cgDir, 'commit-graph'), Buffer.from('CGPH\x01\x01\x00\x00FORGED_GARBAGE'));

    const res = preadmitCandidate({
      repoRoot: repo,
      baseSha: base1,
      candidate: { id: 'hostile', headSha: driverHead },
    });
    expect(fs.existsSync(sentinel)).toBe(false);
    expect(res.verdict).toBe('semantic_conflict');
    expect(res.conflicting_files).toEqual(['src/shared.ts']);
    expect(res.behind_count).toBe(1);
    expect(res.ahead_count).toBe(1);
  });

  test('handles shallow clones, unrelated histories, bare repos, and linked worktrees', () => {
    const { repo, base0 } = initFixtureRepo();
    git(repo, ['checkout', '-q', '-b', 'feat-behind', base0]);
    const featHead = commitFiles(repo, { 'src/f.ts': 'export const f = 1;\n' }, 'feat commit');
    git(repo, ['checkout', '-q', 'main']);
    const base1 = commitFiles(repo, { 'src/m1.ts': 'export const m1 = 1;\n' }, 'm1');
    const base2 = commitFiles(repo, { 'src/m2.ts': 'export const m2 = 2;\n' }, 'm2');

    // 1. Unrelated histories in a full repo -> semantic_conflict
    git(repo, ['checkout', '-q', '--orphan', 'orphan-branch']);
    git(repo, ['rm', '-rf', '-q', '.']);
    const orphanHead = commitFiles(repo, { 'orphan.txt': 'hello\n' }, 'orphan');
    const orphanRes = preadmitCandidate({ repoRoot: repo, baseSha: base2, candidate: { id: 'orphan', headSha: orphanHead } });
    expect(orphanRes.verdict).toBe('semantic_conflict');
    expect(orphanRes.route_to_owner).toBe(true);
    expect(orphanRes.owner_handoff?.conflict_summary).toContain('unrelated git histories');

    // 2. Shallow clone missing common ancestor -> probe_error (not semantic_conflict)
    const shallowDir = makeTempDir('gstack-preadmit-shallow-');
    const fileUrl = pathToFileURL(repo).href;
    git(shallowDir, ['clone', '-q', '--depth', '1', '--no-single-branch', fileUrl, path.join(shallowDir, 'clone')]);
    const shallowRepo = path.join(shallowDir, 'clone');
    const shallowRes = preadmitCandidate({
      repoRoot: shallowRepo,
      baseSha: base2,
      candidate: { id: 'shallow-behind', headSha: featHead },
    });
    expect(shallowRes.verdict).toBe('probe_error');
    expect(shallowRes.admissible).toBe(false);
    expect(shallowRes.route_to_owner).toBe(false);
    expect(shallowRes.detail).toContain('shallow clone');

    // Shallow clone where base IS an ancestor of head still succeeds as clean_current
    git(shallowRepo, ['checkout', '-q', '-b', 'shallow-current', base2]);
    const shallowCurHead = commitFiles(shallowRepo, { 'src/sc.ts': 'export const sc = 1;\n' }, 'commit on shallow base');
    const shallowCurRes = preadmitCandidate({ repoRoot: shallowRepo, baseSha: base2, candidate: { id: 'shallow-cur', headSha: shallowCurHead } });
    expect(shallowCurRes.verdict).toBe('clean_current');
    expect(shallowCurRes.admissible).toBe(true);

    // 3. Bare repo support
    const bareDir = path.join(makeTempDir('gstack-preadmit-bare-'), 'bare.git');
    git(repo, ['clone', '-q', '--bare', repo, bareDir]);
    expect(resolveGitRepoRoot(bareDir)).toBe(fs.realpathSync(bareDir));
    const bareRes = preadmitCandidate({ repoRoot: bareDir, baseSha: base1, candidate: { id: 'bare', headSha: featHead } });
    expect(bareRes.verdict).toBe('mechanical_clean');
    expect(bareRes.admissible).toBe(true);

    // 4. Linked worktree support
    const wtDir = path.join(makeTempDir('gstack-preadmit-wt-'), 'linked-wt');
    git(repo, ['checkout', '-q', 'main']);
    git(repo, ['worktree', 'add', '-q', '--detach', wtDir, base2]);
    try {
      const wtRes = preadmitCandidate({ repoRoot: wtDir, baseSha: base2, candidate: { id: 'wt', headSha: featHead } });
      expect(wtRes.verdict).toBe('mechanical_clean');
      expect(wtRes.behind_count).toBe(2);
    } finally {
      git(repo, ['worktree', 'remove', '--force', wtDir]);
    }
  });

  test('validates inputs, parses merge-tree/candidate specs, and sanitizes formatted reports', () => {
    const { repo, base0 } = initFixtureRepo();
    const treeSha = git(repo, ['rev-parse', 'HEAD^{tree}']);

    expect(normalizeHexSha('A'.repeat(40))).toBe('a'.repeat(40));
    expect(normalizeHexSha('not-a-sha')).toBeNull();
    expect(normalizeManifestDirs()).toEqual(['']);
    expect(normalizeManifestDirs(['./lib/sub/', '.'])).toEqual(['', 'lib/sub']);
    expect(() => normalizeManifestDirs(['../escape'])).toThrow(/path traversal/);
    expect(() => normalizeManifestDirs(['/abs'])).toThrow(/relative/);
    expect(() => normalizeManifestDirs(['C:drive'])).toThrow(/relative/);
    expect(() => normalizeManifestDirs(['a\\b'])).toThrow(/POSIX/);

    const trunc = parseMergeTreeOutput(0, 'a'.repeat(40), '');
    expect(trunc.ok).toBe(false);
    expect(trunc.error).toContain('truncated');
    const timedOut = parseMergeTreeOutput(null, 'unrelated histories', '');
    expect(timedOut.ok).toBe(false);
    expect(timedOut.unrelatedHistories).toBe(false);
    expect(timedOut.conflict).toBe(false);

    const spec = parseCandidateSpec(`pr#42=${base0}@refs/heads/feat#alice`);
    expect(spec).toEqual({ id: 'pr#42', pr: 42, headSha: base0, headRef: 'refs/heads/feat', owner: 'alice' });
    expect(() => parseCandidateSpec('missing-equals')).toThrow(/invalid candidate spec/);
    expect(resolveGitCommitRef(repo, '--flag')).toBeNull();
    expect(resolveGitCommitRef(repo, treeSha)).toBeNull();

    // Non-commit tree SHA and malformed SHA produce invalid_input without aborting batch
    const report = preadmitCandidates({
      repoRoot: repo,
      baseSha: base0,
      candidates: [
        { id: 'tree-not-commit', headSha: treeSha },
        { id: 'bad-sha', headSha: '1234' },
        { id: '  ', headSha: base0 },
        { id: 'ok\ninjected', headSha: base0 },
      ],
    });
    expect(report.summary.invalid_input).toBe(3);
    expect(report.summary.clean_current).toBe(1);
    const formatted = formatPreadmitReport(report);
    expect(formatted).toContain('id=ok\\ninjected');
    expect(formatted.split('\n').filter(l => l.startsWith('CANDIDATE:')).length).toBe(4);
  });

  test('CLI runs detect-only checks and rejects removed verify/isolate flags and verifyCommands JSON', () => {
    const { repo, base0 } = initFixtureRepo();
    git(repo, ['checkout', '-q', '-b', 'feat-ok', base0]);
    const okHead = commitFiles(repo, { 'src/ok.ts': 'export const ok = 1;\n' }, 'ok');
    git(repo, ['checkout', '-q', '-b', 'feat-bad', base0]);
    const badHead = commitFiles(repo, { 'src/shared.ts': 'export const shared = 55;\n' }, 'conflict');
    git(repo, ['checkout', '-q', 'main']);
    const base1 = commitFiles(repo, { 'src/shared.ts': 'export const shared = 66;\n' }, 'main edit');

    // Exit 0 on admissible batch
    const okRun = runCli(['detect', '--repo', repo, '--base-ref', 'main', '--candidate', `pr#1=${okHead}@feat-ok`, '--json'], repo);
    expect(okRun.status).toBe(0);
    const okJson = JSON.parse(okRun.stdout);
    expect(okJson.all_admissible).toBe(true);
    expect(okJson.candidates[0].verdict).toBe('mechanical_clean');

    // Exit 1 on conflict
    const badRun = runCli(['--repo', repo, '--base-sha', base1, '--candidate', `pr#2=${badHead}#bob`], repo);
    expect(badRun.status).toBe(1);
    expect(badRun.stdout).toContain('verdict=semantic_conflict');
    expect(badRun.stdout).toContain('conflicts=src/shared.ts');

    // Exit 2 on removed isolate/verify subcommands & flags
    expect(runCli(['isolate', '--repo', repo, '--base-ref', 'main', '--candidate', `pr#1=${okHead}`], repo).status).toBe(2);
    expect(runCli(['check', '--repo', repo, '--base-ref', 'main', '--candidate', `pr#1=${okHead}`], repo).status).toBe(2);
    expect(runCli(['detect', '--repo', repo, '--base-ref', 'main', '--candidate', `pr#1=${okHead}`, '--verify-bun', 'test'], repo).status).toBe(2);
    expect(runCli(['detect', '--repo', repo, '--base-ref', 'main', '--candidate', `pr#1=${okHead}`, '--timeout-ms', '5000'], repo).status).toBe(2);

    // Exit 2 when --candidates-json includes verifyCommands or invalid headRef type
    const jsonDir = makeTempDir('gstack-preadmit-json-');
    const withVerify = path.join(jsonDir, 'with-verify.json');
    fs.writeFileSync(withVerify, JSON.stringify([{ id: '1', headSha: okHead, verifyCommands: [{ name: 't', cmd: 'bun', args: ['test'] }] }]));
    const verifyReject = runCli(['detect', '--repo', repo, '--base-ref', 'main', '--candidates-json', withVerify], repo);
    expect(verifyReject.status).toBe(2);
    expect(verifyReject.stderr).toContain('detect-only');

    const badRefJson = path.join(jsonDir, 'bad-ref.json');
    fs.writeFileSync(badRefJson, JSON.stringify([{ id: '1', headSha: okHead, headRef: 123 }]));
    const refReject = runCli(['detect', '--repo', repo, '--base-ref', 'main', '--candidates-json', badRefJson], repo);
    expect(refReject.status).toBe(2);
    expect(refReject.stderr).toContain('headRef');

    // Valid --candidates-json + repeated --candidates-json merges all files (never drops earlier blocked batch)
    const validJsonA = path.join(jsonDir, 'batch-a.json');
    const validJsonB = path.join(jsonDir, 'batch-b.json');
    fs.writeFileSync(validJsonA, JSON.stringify([{ id: 'pr#10', pr: 10, owner: 'alice', headSha: badHead, headRef: 'feat-bad' }]));
    fs.writeFileSync(validJsonB, JSON.stringify([{ id: 'pr#11', pr: 11, owner: 'bob', headSha: okHead, headRef: 'feat-ok' }]));
    const validOnly = runCli(['detect', '--repo', repo, '--base-ref', 'main', '--candidates-json', validJsonB, '--json'], repo);
    expect(validOnly.status).toBe(0);
    expect(JSON.parse(validOnly.stdout).summary.admissible).toBe(1);

    const repeated = runCli(['detect', '--repo', repo, '--base-ref', 'main', '--candidates-json', validJsonA, '--candidates-json', validJsonB, '--json'], repo);
    expect(repeated.status).toBe(1);
    const repJson = JSON.parse(repeated.stdout);
    expect(repJson.summary.total).toBe(2);
    expect(repJson.summary.semantic_conflict).toBe(1);
    expect(repJson.summary.mechanical_clean).toBe(1);

    // --manifest-dir forwarding detects nested drift and rejects traversal / empty with exit 2
    git(repo, ['checkout', '-q', '-b', 'nested-base', base0]);
    const nestedBase0 = commitFiles(repo, { 'pkg/sub/package.json': JSON.stringify({ name: 'sub', dependencies: { a: '1' } }) + '\n' }, 'nested init');
    git(repo, ['checkout', '-q', '-b', 'nested-feat', nestedBase0]);
    const nestedHead = commitFiles(repo, { 'src/nf.ts': 'export const nf = 1;\n' }, 'nested feat');
    git(repo, ['checkout', '-q', 'nested-base']);
    const nestedBase1 = commitFiles(repo, { 'pkg/sub/package.json': JSON.stringify({ name: 'sub', dependencies: { a: '2' } }) + '\n' }, 'nested bump');
    const cliDrift = runCli(['detect', '--repo', repo, '--base-sha', nestedBase1, '--manifest-dir', 'pkg/sub', '--candidate', `pr#20=${nestedHead}`, '--json'], repo);
    expect(cliDrift.status).toBe(1);
    expect(JSON.parse(cliDrift.stdout).candidates[0].verdict).toBe('dependency_drift');
    expect(runCli(['detect', '--repo', repo, '--base-ref', 'main', '--manifest-dir', '../escape', '--candidate', `pr#1=${okHead}`], repo).status).toBe(2);
    expect(runCli(['detect', '--repo', repo, '--base-ref', 'main', '--manifest-dir', '', '--candidate', `pr#1=${okHead}`], repo).status).toBe(2);

    // Duplicate single-value flags and empty/whitespace flag values exit 2
    expect(runCli(['detect', '--repo', repo, '--repo', repo, '--base-ref', 'main', '--candidate', `pr#1=${okHead}`], repo).status).toBe(2);
    expect(runCli(['detect', '--repo', repo, '--base-sha', base1, '--base-sha', base1, '--candidate', `pr#1=${okHead}`], repo).status).toBe(2);
    expect(runCli(['detect', '--repo', repo, '--base-ref', 'main', '--base-ref', 'main', '--candidate', `pr#1=${okHead}`], repo).status).toBe(2);
    expect(runCli(['detect', '--repo', '', '--base-ref', 'main', '--candidate', `pr#1=${okHead}`], repo).status).toBe(2);
    expect(runCli(['detect', '--repo', repo, '--base-ref', '   ', '--candidate', `pr#1=${okHead}`], repo).status).toBe(2);
    expect(runCli(['detect', '--repo', repo, '--base-ref', 'main', '--candidates-json', '', '--candidate', `pr#1=${okHead}`], repo).status).toBe(2);
    expect(runCli(['detect', '--repo', repo, '--base-sha', 'not-a-sha', '--candidate', `pr#1=${okHead}`], repo).status).toBe(2);
  });

  test('contract: literal pathspecs, ancestor symlink/submodule fail-closed, revalidate precedence, bounded rename limits, SHA-256, and spec parsing', () => {
    // 1. Bounded rename limits (never unlimited 0)
    const cfg = new Map(MERGE_TREE_CONFIG_ENTRIES);
    expect(Number(cfg.get('merge.renameLimit'))).toBeGreaterThan(0);
    expect(Number(cfg.get('diff.renameLimit'))).toBeGreaterThan(0);

    // 2. Strict parseCandidateSpec & normalizeManifestDirs validation
    const dummySha = 'a'.repeat(40);
    expect(() => parseCandidateSpec(`pr#1=${dummySha}@`)).toThrow(/headRef/);
    expect(() => parseCandidateSpec(`pr#1=${dummySha}@#alice`)).toThrow(/headRef/);
    expect(() => parseCandidateSpec(`pr#1=${dummySha}@-bad`)).toThrow(/headRef/);
    expect(() => parseCandidateSpec(`pr#1=${dummySha}#alice@refs/heads/feat`)).toThrow(/precede/);
    expect(() => parseCandidateSpec(`pr#1=${dummySha}#`)).toThrow(/owner/);
    expect(() => normalizeManifestDirs([''])).toThrow(/non-empty/);
    expect(() => normalizeManifestDirs(['  .  '])).toThrow(/whitespace/);

    // 3. Colon-prefixed manifestDirs (literal pathspecs) + ancestor symlink/submodule fail-closed
    // Build all special-path/mode commits through an isolated temporary GIT_INDEX_FILE + commit-tree
    // so NTFS-illegal paths like :dir/package.json never enter the working tree on Windows.
    const { repo, base0 } = initFixtureRepo();
    git(repo, ['checkout', '-q', 'main']);
    const colonBase0 = commitFiles(repo, {
      'real-pkg/package.json': JSON.stringify({ name: 'real', dependencies: { a: '1' } }) + '\n',
    }, 'add real-pkg');
    const hashBlob = (content: string): string => {
      const tmpBlob = path.join(makeTempDir('gstack-preadmit-blob-'), 'blob');
      fs.writeFileSync(tmpBlob, content);
      return git(repo, ['hash-object', '-w', tmpBlob]);
    };
    const commitFromIsolatedIndex = (parentSha: string, cacheinfos: string[], msg: string): string => {
      const idxFile = path.join(makeTempDir('gstack-preadmit-idx-'), 'index');
      const idxEnv = { GIT_INDEX_FILE: idxFile };
      git(repo, ['read-tree', parentSha], idxEnv);
      for (const spec of cacheinfos) git(repo, ['update-index', '--add', '--cacheinfo', spec], idxEnv);
      const tree = git(repo, ['write-tree'], idxEnv);
      return git(repo, ['commit-tree', tree, '-p', parentSha, '-m', msg], idxEnv);
    };
    const colonBlob1 = hashBlob(JSON.stringify({ name: 'colon', dependencies: { c: '1' } }) + '\n');
    const colonBlob2 = hashBlob(JSON.stringify({ name: 'colon', dependencies: { c: '2' } }) + '\n');
    const appLinkBlob = hashBlob('real-pkg');
    const ancFileBlob = hashBlob('export const anc = 1;\n');
    const realPkgBumpedBlob = hashBlob(JSON.stringify({ name: 'real', dependencies: { a: '2' } }) + '\n');

    const anchor = commitFromIsolatedIndex(colonBase0, [
      `100644,${colonBlob1},:dir/package.json`,
      `120000,${appLinkBlob},app`,
      `160000,${base0},vendor/sub`,
    ], 'add colon dir, symlink ancestor, and submodule');
    const ancHead = commitFromIsolatedIndex(anchor, [`100644,${ancFileBlob},src/anc.ts`], 'feature commit');
    const colonBase1 = commitFromIsolatedIndex(anchor, [`100644,${colonBlob2},:dir/package.json`], 'bump :dir/package.json');
    const colonRes = preadmitCandidate({ repoRoot: repo, baseSha: colonBase1, manifestDirs: [':dir'], candidate: { id: 'colon', headSha: ancHead } });
    expect(colonRes.verdict).toBe('dependency_drift');
    expect(colonRes.drifted_manifests).toEqual([':dir/package.json']);

    // Ancestor symlink app -> real-pkg where real-pkg/package.json bumped -> fails closed as dependency_drift
    const symAncBase = commitFromIsolatedIndex(anchor, [`100644,${realPkgBumpedBlob},real-pkg/package.json`], 'bump symlink target package.json');
    const symAncRes = preadmitCandidate({ repoRoot: repo, baseSha: symAncBase, manifestDirs: ['app'], candidate: { id: 'sym-anc', headSha: ancHead } });
    expect(symAncRes.verdict).toBe('dependency_drift');
    expect(symAncRes.drifted_manifests).toEqual(['app']);

    // Ancestor gitlink submodule vendor/sub bumped -> fails closed as dependency_drift
    const submodBase = commitFromIsolatedIndex(anchor, [`160000,${colonBase0},vendor/sub`], 'bump vendor/sub gitlink');
    const submodRes = preadmitCandidate({ repoRoot: repo, baseSha: submodBase, manifestDirs: ['vendor/sub'], candidate: { id: 'submod', headSha: ancHead } });
    expect(submodRes.verdict).toBe('dependency_drift');
    expect(submodRes.drifted_manifests).toEqual(['vendor/sub']);

    // 4. finalizeBatchVerdicts honors revalidate baseSha override when local baseRef lags, and clears stale conflict/probe fields on final base_moved
    const confBlob = hashBlob('export const shared = 777;\n');
    const lagBlob = hashBlob('export const shared = 888;\n');
    const confHead = commitFromIsolatedIndex(anchor, [`100644,${confBlob},src/shared.ts`], 'conflict branch');
    const lagBase0 = anchor;
    const lagBase1 = commitFromIsolatedIndex(anchor, [`100644,${lagBlob},src/shared.ts`], 'advance lag base');
    git(repo, ['update-ref', 'refs/heads/main-lag', lagBase0]); // local main-lag lags at lagBase0 while lagBase1 exists in object store
    const stages: string[] = [];
    const overrideRes = preadmitCandidate({
      repoRoot: repo,
      baseSha: lagBase1,
      baseRef: 'main-lag',
      candidate: { id: 'override', headSha: ancHead },
      revalidate: ({ stage }) => { stages.push(stage); return { baseSha: lagBase1, headSha: ancHead }; },
    });
    expect(overrideRes.verdict).toBe('mechanical_clean');
    expect(overrideRes.admissible).toBe(true);
    expect(stages).toEqual(['pre_probe', 'final']);

    // Final-stage base_moved demotes semantic_conflict and clears all stale conflict and probe fields
    const demotedConf = preadmitCandidate({
      repoRoot: repo,
      baseSha: lagBase1,
      candidate: { id: 'conf', headSha: confHead },
      revalidate: ({ stage }) => (stage === 'final' ? { baseSha: colonBase1 } : undefined),
    });
    expect(demotedConf.verdict).toBe('base_moved');
    expect(demotedConf.merge_classification).toBe('error');
    expect(demotedConf.merged_tree_sha).toBeNull();
    expect(demotedConf.head_tree_sha).toBeNull();
    expect(demotedConf.merge_base_sha).toBeNull();
    expect(demotedConf.behind_count).toBeNull();
    expect(demotedConf.ahead_count).toBeNull();
    expect(demotedConf.route_to_owner).toBe(false);
    expect(demotedConf.owner_handoff).toBeNull();
    expect(demotedConf.conflicting_files).toEqual([]);
    expect(demotedConf.conflict_details).toEqual([]);
    expect(demotedConf.conflict_summary).toBeNull();

    // Simultaneous head+base move at final stage prioritizes head_moved on that candidate and demotes sibling to base_moved
    const finalBoth = preadmitCandidates({
      repoRoot: repo,
      baseSha: lagBase1,
      candidates: [
        { id: 'c1', headSha: ancHead },
        { id: 'c2', headSha: confHead },
      ],
      revalidate: ({ candidate, stage }) => (stage === 'final' && candidate.id === 'c2' ? { headSha: ancHead, baseSha: colonBase1 } : undefined),
    });
    expect(finalBoth.candidates[0]!.verdict).toBe('base_moved');
    expect(finalBoth.candidates[1]!.verdict).toBe('head_moved');
    expect(finalBoth.candidates[1]!.conflicting_files).toEqual([]);

    // 5. SHA-256 repository end-to-end support
    const sha256Repo = makeTempDir('gstack-preadmit-sha256-');
    git(sha256Repo, ['init', '-q', '--object-format=sha256', '-b', 'main']);
    const sBase0 = commitFiles(sha256Repo, { 'a.txt': 'v1\n' }, 'init sha256');
    expect(sBase0).toMatch(/^[0-9a-f]{64}$/);
    git(sha256Repo, ['checkout', '-q', '-b', 'feat', sBase0]);
    const sHead = commitFiles(sha256Repo, { 'b.txt': 'feat\n' }, 'feat sha256');
    git(sha256Repo, ['checkout', '-q', 'main']);
    const sBase1 = commitFiles(sha256Repo, { 'c.txt': 'main\n' }, 'main sha256');
    const sRes = preadmitCandidate({ repoRoot: sha256Repo, baseSha: sBase1, candidate: { id: 'sha256', headSha: sHead } });
    expect(sRes.verdict).toBe('mechanical_clean');
    expect(sRes.merged_tree_sha).toMatch(/^[0-9a-f]{64}$/);

    // 6. Colon-in-path repo exercises GIT_ALTERNATE_OBJECT_DIRECTORIES quoting on POSIX
    if (process.platform !== 'win32') {
      const colonParent = makeTempDir('gstack-preadmit-colonpath-');
      const colonRepo = path.join(colonParent, 'repo:with:colons');
      fs.mkdirSync(colonRepo, { recursive: true });
      git(colonRepo, ['init', '-q', '-b', 'main']);
      const cBase0 = commitFiles(colonRepo, { 'a.txt': '1\n' }, 'init');
      git(colonRepo, ['checkout', '-q', '-b', 'feat', cBase0]);
      const cHead = commitFiles(colonRepo, { 'b.txt': '2\n' }, 'feat');
      git(colonRepo, ['checkout', '-q', 'main']);
      const cBase1 = commitFiles(colonRepo, { 'c.txt': '3\n' }, 'main');
      const cRes = preadmitCandidate({ repoRoot: colonRepo, baseSha: cBase1, candidate: { id: 'colon-path', headSha: cHead } });
      expect(cRes.verdict).toBe('mechanical_clean');
      expect(cRes.admissible).toBe(true);
    }
  });

  test('regression: pre-probe move guard classifies force-pushed unfetched heads as head_moved and polishes edge cases', () => {
    const { repo, base0 } = initFixtureRepo();
    git(repo, ['checkout', '-q', '-b', 'feat-live', base0]);
    const liveHead = commitFiles(repo, { 'src/live.ts': 'export const live = 1;\n' }, 'live head');
    git(repo, ['checkout', '-q', 'main']);
    const base1 = commitFiles(repo, { 'docs/base1.md': '1\n' }, 'base1');
    const base2 = commitFiles(repo, { 'docs/base2.md': '2\n' }, 'base2');
    git(repo, ['reset', '-q', '--hard', base1]);

    // Simulate a PR whose old queued headSha was force-pushed away before fetch (never present in local objects)
    const missingOldHead = 'd'.repeat(40);
    const missingOtherHead = 'e'.repeat(40);

    // 1. Force-push-before-fetch via headRef -> head_moved with real observed_head_sha (NOT invalid_input)
    const fpViaRef = preadmitCandidate({
      repoRoot: repo,
      baseSha: base1,
      candidate: { id: 'pr#201', pr: 201, headSha: missingOldHead, headRef: 'feat-live' },
    });
    expect(fpViaRef.verdict).toBe('head_moved');
    expect(fpViaRef.admissible).toBe(false);
    expect(fpViaRef.observed_head_sha).toBe(liveHead);
    expect(fpViaRef.merge_classification).toBe('error');
    expect(fpViaRef.merged_tree_sha).toBeNull();
    expect(fpViaRef.detail).toContain('candidate head moved before merge-tree probe');
    const cliFp = runCli(['detect', '--repo', repo, '--base-sha', base1, '--candidate', `pr#201=${missingOldHead}@feat-live`, '--json'], repo);
    expect(cliFp.status).toBe(1);
    const cliFpJson = JSON.parse(cliFp.stdout);
    expect(cliFpJson.candidates[0].verdict).toBe('head_moved');
    expect(cliFpJson.candidates[0].observed_head_sha).toBe(liveHead);

    // 2. Force-push-before-fetch via revalidate hook (no headRef) -> head_moved with real observed_head_sha
    const fpViaHook = preadmitCandidate({
      repoRoot: repo,
      baseSha: base1,
      candidate: { id: 'pr#202', headSha: missingOldHead },
      revalidate: ({ stage }) => (stage === 'pre_probe' ? { headSha: liveHead } : undefined),
    });
    expect(fpViaHook.verdict).toBe('head_moved');
    expect(fpViaHook.observed_head_sha).toBe(liveHead);

    // 3. Deleted headRef alongside missing headSha -> head_moved with observed_head_sha: null
    const deletedRef = preadmitCandidate({
      repoRoot: repo,
      baseSha: base1,
      candidate: { id: 'pr#203', headSha: missingOldHead, headRef: 'refs/heads/does-not-exist' },
    });
    expect(deletedRef.verdict).toBe('head_moved');
    expect(deletedRef.observed_head_sha).toBeNull();

    // 4. Batch propagation: missing headSha candidate observing a moved baseRef still demotes sibling candidate
    const batchWithMissing = preadmitCandidates({
      repoRoot: repo,
      baseSha: base1,
      candidates: [
        { id: 'pr#204', headSha: liveHead, headRef: 'feat-live' },
        { id: 'pr#205', headSha: missingOldHead, headRef: 'feat-live' },
      ],
      revalidate: ({ candidate, stage }) => (stage === 'pre_probe' && candidate.id === 'pr#205' ? { baseSha: base2, headSha: liveHead } : undefined),
    });
    expect(batchWithMissing.candidates[0]!.verdict).toBe('base_moved');
    expect(batchWithMissing.candidates[0]!.observed_base_sha).toBe(base2);
    expect(batchWithMissing.candidates[0]!.merge_classification).toBe('error');
    expect(batchWithMissing.candidates[0]!.merged_tree_sha).toBeNull();
    expect(batchWithMissing.candidates[1]!.verdict).toBe('head_moved');
    expect(batchWithMissing.candidates[1]!.observed_head_sha).toBe(liveHead);
    expect(batchWithMissing.candidates[1]!.observed_base_sha).toBe(base2);

    // 5. True invalid_input (missing commit with no headRef and no move, or malformed SHA) nulls observed_head_sha
    const trulyMissing = preadmitCandidate({
      repoRoot: repo,
      baseSha: base1,
      candidate: { id: 'pr#206', headSha: missingOtherHead },
    });
    expect(trulyMissing.verdict).toBe('invalid_input');
    expect(trulyMissing.observed_head_sha).toBeNull();
    expect(trulyMissing.detail).toContain('not found');

    const malformed = preadmitCandidate({
      repoRoot: repo,
      baseSha: base1,
      candidate: { id: 'pr#207', headSha: 'not-a-sha' },
    });
    expect(malformed.verdict).toBe('invalid_input');
    expect(malformed.observed_head_sha).toBeNull();

    // 6. normalizeManifestDirs rejects ./C:/foo and .//C:bar drive prefixes after stripping leading ./
    expect(() => normalizeManifestDirs(['./C:/foo'])).toThrow(/relative/);
    expect(() => normalizeManifestDirs(['./c:bar'])).toThrow(/relative/);
    expect(() => normalizeManifestDirs(['.//D:/pkg'])).toThrow(/relative/);

    // 7. Isolated bare merge-tree intentionally ignores repo .gitattributes merge=union (conservative routing)
    git(repo, ['checkout', '-q', '-b', 'union-anchor', base0]);
    const unionAnchor = commitFiles(repo, {
      '.gitattributes': 'notes.txt merge=union\n',
      'notes.txt': 'line1\n',
    }, 'add union gitattributes');
    git(repo, ['checkout', '-q', '-b', 'union-feat', unionAnchor]);
    const unionHead = commitFiles(repo, { 'notes.txt': 'line1\nfeat\n' }, 'feat note');
    git(repo, ['checkout', '-q', '-b', 'union-base', unionAnchor]);
    const unionBase = commitFiles(repo, { 'notes.txt': 'line1\nmain\n' }, 'main note');
    const unionRes = preadmitCandidate({ repoRoot: repo, baseSha: unionBase, candidate: { id: 'union', headSha: unionHead } });
    expect(unionRes.verdict).toBe('semantic_conflict');
    expect(unionRes.route_to_owner).toBe(true);
    expect(unionRes.merged_tree_sha).toBeNull();
    expect(unionRes.conflicting_files).toEqual(['notes.txt']);
  });

  test('contract: negative/boundary API & CLI paths, npm-shrinkwrap/pnpm/catalog drift, and O(ancestors) listing', () => {
    const { repo, base0 } = initFixtureRepo();
    git(repo, ['checkout', '-q', '-b', 'feat-neg', base0]);
    const featHead = commitFiles(repo, { 'src/neg.ts': 'export const neg = 1;\n' }, 'feat neg');
    git(repo, ['checkout', '-q', 'main']);

    // 1. Negative & boundary API inputs (empty candidates, non-git dir, missing base, SHA length mismatch, custom resolveRef)
    const emptyBatch = preadmitCandidates({ repoRoot: repo, baseSha: base0, candidates: [] });
    expect(emptyBatch.all_admissible).toBe(false);
    expect(emptyBatch.summary.total).toBe(0);

    const nonGitDir = makeTempDir('gstack-preadmit-nongit-');
    expect(() => preadmitCandidates({ repoRoot: nonGitDir, baseSha: base0, candidates: [] })).toThrow(/not inside a git/);
    expect(() => preadmitCandidates({ repoRoot: repo, candidates: [] })).toThrow(/requires baseSha or baseRef/);
    expect(() => preadmitCandidates({ repoRoot: repo, baseSha: 'a'.repeat(64), candidates: [] })).toThrow(/40-hex/);
    const badLenHead = preadmitCandidate({ repoRoot: repo, baseSha: base0, candidate: { id: 'sha256-in-sha1', headSha: 'a'.repeat(64) } });
    expect(badLenHead.verdict).toBe('invalid_input');
    expect(badLenHead.observed_head_sha).toBeNull();

    const customResolve = preadmitCandidate({
      repoRoot: repo,
      baseRef: 'virtual/main',
      resolveRef: (_root, ref) => (ref === 'virtual/main' ? base0 : ref === 'virtual/head' ? featHead : null),
      candidate: { id: 'custom-ref', headSha: featHead, headRef: 'virtual/head' },
    });
    expect(customResolve.verdict).toBe('clean_current');
    expect(customResolve.admissible).toBe(true);

    // 2. Base-side lockfile deletion, npm-shrinkwrap.json addition/modification, pnpm-workspace.yaml, and pnpm/catalog/packageManager keys
    git(repo, ['checkout', '-q', '-b', 'main-del-lock', base0]);
    fs.rmSync(path.join(repo, 'bun.lock'));
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'delete bun.lock']);
    const baseDeletedLock = git(repo, ['rev-parse', 'HEAD']);
    const delLockRes = preadmitCandidate({ repoRoot: repo, baseSha: baseDeletedLock, candidate: { id: 'del-lock', headSha: featHead } });
    expect(delLockRes.verdict).toBe('dependency_drift');
    expect(delLockRes.drifted_manifests).toEqual(['bun.lock']);

    git(repo, ['checkout', '-q', '-b', 'main-shrinkwrap', base0]);
    const baseShrinkwrap0 = commitFiles(repo, { 'npm-shrinkwrap.json': '{"lockfileVersion":3,"packages":{"":{"version":"1.0.0"}}}\n' }, 'add shrinkwrap');
    git(repo, ['checkout', '-q', '-b', 'feat-shrinkwrap', baseShrinkwrap0]);
    const shrinkHead = commitFiles(repo, { 'src/sw.ts': 'export const sw = 1;\n' }, 'feat on shrinkwrap');
    git(repo, ['checkout', '-q', 'main-shrinkwrap']);
    const baseShrinkwrap1 = commitFiles(repo, { 'npm-shrinkwrap.json': '{"lockfileVersion":3,"packages":{"":{"version":"1.0.1"}}}\n' }, 'bump shrinkwrap');
    const swRes = preadmitCandidate({ repoRoot: repo, baseSha: baseShrinkwrap1, candidate: { id: 'sw', headSha: shrinkHead } });
    expect(swRes.verdict).toBe('dependency_drift');
    expect(swRes.drifted_manifests).toEqual(['npm-shrinkwrap.json']);

    git(repo, ['checkout', '-q', '-b', 'main-pnpm-ws', base0]);
    const basePnpmWs = commitFiles(repo, { 'pnpm-workspace.yaml': 'packages:\n  - packages/*\ncatalog:\n  zod: ^3.24.0\n' }, 'add pnpm-workspace.yaml');
    const pnpmWsRes = preadmitCandidate({ repoRoot: repo, baseSha: basePnpmWs, candidate: { id: 'pnpm-ws', headSha: featHead } });
    expect(pnpmWsRes.verdict).toBe('dependency_drift');
    expect(pnpmWsRes.drifted_manifests).toEqual(['pnpm-workspace.yaml']);

    git(repo, ['checkout', '-q', '-b', 'main-dep-keys', base0]);
    const baseDepKeys = commitFiles(repo, {
      'package.json': JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        dependencies: { alpha: '^1.0.0', beta: '^2.0.0' },
        pnpm: { overrides: { alpha: '1.2.3' } },
        catalog: { react: '^19.0.0' },
        packageManager: 'pnpm@10.0.0',
        scripts: { test: 'echo ok' },
      }, null, 2) + '\n',
    }, 'add pnpm overrides, catalog, and packageManager');
    const depKeysRes = preadmitCandidate({ repoRoot: repo, baseSha: baseDepKeys, candidate: { id: 'dep-keys', headSha: featHead } });
    expect(depKeysRes.verdict).toBe('dependency_drift');
    expect(depKeysRes.drifted_manifests).toEqual(['package.json']);

    // 3. Ancestor dir with many sibling files + valid nested manifestDir does not expand siblings or false-drift
    git(repo, ['checkout', '-q', '-b', 'main-wide-anc', base0]);
    const wideFiles: Record<string, string> = { 'wide/sub/package.json': JSON.stringify({ name: 'sub', dependencies: { x: '1' } }) + '\n' };
    for (let i = 0; i < 40; i += 1) wideFiles[`wide/sibling-${i}.txt`] = `sibling ${i}\n`;
    const wideBase0 = commitFiles(repo, wideFiles, 'add wide ancestor dir');
    git(repo, ['checkout', '-q', '-b', 'feat-wide', wideBase0]);
    const wideHead = commitFiles(repo, { 'src/w.ts': 'export const w = 1;\n' }, 'wide feat');
    git(repo, ['checkout', '-q', 'main-wide-anc']);
    const wideBase1 = commitFiles(repo, { 'wide/sibling-0.txt': 'changed sibling\n' }, 'touch sibling only');
    const wideClean = preadmitCandidate({ repoRoot: repo, baseSha: wideBase1, manifestDirs: ['wide/sub'], candidate: { id: 'wide', headSha: wideHead } });
    expect(wideClean.verdict).toBe('mechanical_clean');
    expect(wideClean.drifted_manifests).toEqual([]);

    // 4. Negative CLI usage paths (exit 2)
    const cliDir = makeTempDir('gstack-preadmit-cli-neg-');
    const badJsonFile = path.join(cliDir, 'bad.json');
    const objJsonFile = path.join(cliDir, 'obj.json');
    const emptyArrFile = path.join(cliDir, 'empty.json');
    const badEntryFile = path.join(cliDir, 'bad-entry.json');
    const badOwnerFile = path.join(cliDir, 'bad-owner.json');
    const badPrFile = path.join(cliDir, 'bad-pr.json');
    fs.writeFileSync(badJsonFile, '{not json');
    fs.writeFileSync(objJsonFile, '{"id":"1"}');
    fs.writeFileSync(emptyArrFile, '[]');
    fs.writeFileSync(badEntryFile, '[null]');
    fs.writeFileSync(badOwnerFile, JSON.stringify([{ id: '1', headSha: featHead, owner: 42 }]));
    fs.writeFileSync(badPrFile, JSON.stringify([{ id: '1', headSha: featHead, pr: true }]));

    expect(runCli(['detect', '--repo', repo, '--base-ref', 'main', '--candidates-json', path.join(cliDir, 'missing.json')], repo).status).toBe(2);
    expect(runCli(['detect', '--repo', repo, '--base-ref', 'main', '--candidates-json', badJsonFile], repo).status).toBe(2);
    expect(runCli(['detect', '--repo', repo, '--base-ref', 'main', '--candidates-json', objJsonFile], repo).status).toBe(2);
    expect(runCli(['detect', '--repo', repo, '--base-ref', 'main', '--candidates-json', emptyArrFile], repo).status).toBe(2);
    expect(runCli(['detect', '--repo', repo, '--base-ref', 'main', '--candidates-json', badEntryFile], repo).status).toBe(2);
    expect(runCli(['detect', '--repo', repo, '--base-ref', 'main', '--candidates-json', badOwnerFile], repo).status).toBe(2);
    expect(runCli(['detect', '--repo', repo, '--base-ref', 'main', '--candidates-json', badPrFile], repo).status).toBe(2);
    expect(runCli(['detect', '--repo', repo, '--candidate', `pr#1=${featHead}`], repo).status).toBe(2);
    expect(runCli(['detect', '--repo', nonGitDir, '--base-ref', 'main', '--candidate', `pr#1=${featHead}`], repo).status).toBe(2);
    expect(runCli(['detect', '--repo', repo, '--base-sha', 'f'.repeat(40), '--candidate', `pr#1=${featHead}`], repo).status).toBe(2);
    expect(runCli(['detect', '--repo', repo, '--base-ref', 'refs/heads/no-such-base', '--candidate', `pr#1=${featHead}`], repo).status).toBe(2);
    expect(runCli(['detect', '--repo', repo, '--base-ref', 'main', '--candidate'], repo).status).toBe(2);

    // 5. CLI exit code 3 on unexpected runtime error before a report can be emitted
    const blockingFile = path.join(cliDir, 'not-a-dir');
    fs.writeFileSync(blockingFile, 'x');
    const exit3Run = spawnSync(process.execPath, [...bunIsolationArgs(), CLI_PATH, 'detect', '--repo', repo, '--base-sha', base0, '--candidate', `pr#1=${featHead}`], {
      cwd: repo,
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, TMPDIR: blockingFile, TEMP: blockingFile, TMP: blockingFile },
    });
    expect(exit3Run.status).toBe(3);
    expect(exit3Run.stdout).toBe('');
    expect(exit3Run.stderr).toContain('runtime error');

    // 6. Isolated catalogs key triggers dependency_drift without catalog/pnpm/packageManager
    git(repo, ['checkout', '-q', '-b', 'main-catalogs-only', base0]);
    const baseCatalogsOnly = commitFiles(repo, {
      'package.json': JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        dependencies: { alpha: '^1.0.0', beta: '^2.0.0' },
        catalogs: { default: { react: '^19.0.0' } },
        scripts: { test: 'echo ok' },
      }, null, 2) + '\n',
    }, 'add isolated catalogs key');
    const catalogsRes = preadmitCandidate({ repoRoot: repo, baseSha: baseCatalogsOnly, candidate: { id: 'catalogs-only', headSha: featHead } });
    expect(catalogsRes.verdict).toBe('dependency_drift');
    expect(catalogsRes.drifted_manifests).toEqual(['package.json']);

    // 7. Library empty/invalid baseRef and headRef rejection + status=0 non-Auto merge-tree info message
    expect(() => preadmitCandidates({ repoRoot: repo, baseSha: base0, baseRef: '', candidates: [] })).toThrow(/invalid baseRef/);
    const emptyHeadRef = preadmitCandidate({ repoRoot: repo, baseSha: base0, candidate: { id: 'empty-href', headSha: featHead, headRef: '' } });
    expect(emptyHeadRef.verdict).toBe('invalid_input');
    expect(emptyHeadRef.detail).toContain('headRef');
    const cleanNotice = parseMergeTreeOutput(0, `${'a'.repeat(40)}\x00\x001\x00src/a.ts\x00Rename notice\x00Renamed cleanly\x00`, '');
    expect(cleanNotice.ok).toBe(true);
    expect(cleanNotice.conflictDetails).toEqual([]);
    expect(cleanNotice.conflictMessages).toEqual([]);
    expect(cleanNotice.infoMessages).toEqual(['Renamed cleanly']);
  });

  test('regression: depth-grouped ls-tree catches unfetched gitlinks, tree-OID gitlinks, and blobless partial-clone non-tree ancestors', () => {
    const { repo, base0 } = initFixtureRepo();
    git(repo, ['config', 'uploadpack.allowFilter', 'true']);
    git(repo, ['checkout', '-q', 'main']);
    const localTreeOid = git(repo, ['rev-parse', `${base0}^{tree}`]);

    const hashBlob = (content: string): string => {
      const tmpBlob = path.join(makeTempDir('gstack-preadmit-blob-'), 'blob');
      fs.writeFileSync(tmpBlob, content);
      return git(repo, ['hash-object', '-w', tmpBlob]);
    };
    const commitFromIsolatedIndex = (parentSha: string, cacheinfos: string[], msg: string): string => {
      const idxFile = path.join(makeTempDir('gstack-preadmit-idx-'), 'index');
      const idxEnv = { GIT_INDEX_FILE: idxFile };
      git(repo, ['read-tree', parentSha], idxEnv);
      for (const spec of cacheinfos) git(repo, ['update-index', '--add', '--cacheinfo', spec], idxEnv);
      const tree = git(repo, ['write-tree'], idxEnv);
      return git(repo, ['commit-tree', tree, '-p', parentSha, '-m', msg], idxEnv);
    };

    const unfetchedOid1 = '1'.repeat(40);
    const unfetchedOid2 = '2'.repeat(40);
    const symBlob = hashBlob('real-pkg');
    const fileBlob = hashBlob('plain file masquerading as ancestor dir\n');
    const featBlob = hashBlob('export const partialFeat = 1;\n');
    const baseNoteBlob = hashBlob('base note\n');
    const nestedPkgBlob = hashBlob(JSON.stringify({ name: 'nested', dependencies: { x: '1' } }) + '\n');

    const anchor = commitFromIsolatedIndex(base0, [
      `160000,${unfetchedOid1},vendor/unfetched`,
      `160000,${localTreeOid},vendor/tree-oid`,
      `120000,${symBlob},sym-anc`,
      `100644,${fileBlob},file-anc`,
    ], 'add unfetched gitlink, tree-OID gitlink, symlink ancestor, and file ancestor');
    const featHead = commitFromIsolatedIndex(anchor, [`100644,${featBlob},src/partial-feat.ts`], 'candidate feature');
    const baseUnfetchedBump = commitFromIsolatedIndex(anchor, [
      `160000,${unfetchedOid2},vendor/unfetched`,
      `100644,${baseNoteBlob},docs/base-note.md`,
    ], 'advance base and bump unfetched gitlink');
    const baseDisjoint = commitFromIsolatedIndex(anchor, [
      `100644,${baseNoteBlob},docs/disjoint.md`,
    ], 'advance base on disjoint file');

    // Publish commits on branches so a --filter=blob:none clone receives all commits and trees without blobs
    git(repo, ['update-ref', 'refs/heads/partial-head', featHead]);
    git(repo, ['update-ref', 'refs/heads/partial-base-bump', baseUnfetchedBump]);
    git(repo, ['update-ref', 'refs/heads/partial-base-disjoint', baseDisjoint]);

    // (a) Unfetched 160000 gitlink submodule ancestor fails closed as dependency_drift
    const unfetchedRes = preadmitCandidate({
      repoRoot: repo,
      baseSha: baseUnfetchedBump,
      manifestDirs: ['vendor/unfetched'],
      candidate: { id: 'unfetched-gitlink', headSha: featHead },
    });
    expect(unfetchedRes.verdict).toBe('dependency_drift');
    expect(unfetchedRes.admissible).toBe(false);
    expect(unfetchedRes.drifted_manifests).toEqual(['vendor/unfetched']);

    // (c) 160000 gitlink pointing to a local tree OID fails closed as dependency_drift (never mistaken for a 040000 tree)
    const treeOidRes = preadmitCandidate({
      repoRoot: repo,
      baseSha: baseDisjoint,
      manifestDirs: ['vendor/tree-oid'],
      candidate: { id: 'tree-oid-gitlink', headSha: featHead },
    });
    expect(treeOidRes.verdict).toBe('dependency_drift');
    expect(treeOidRes.admissible).toBe(false);
    expect(treeOidRes.drifted_manifests).toEqual(['vendor/tree-oid']);

    // (b) Blobless partial clone (--filter=blob:none --no-checkout) with GIT_NO_LAZY_FETCH=1 catches unfetched 120000 symlink & 100644 file ancestors
    const partialParent = makeTempDir('gstack-preadmit-partial-');
    const partialRepo = path.join(partialParent, 'clone');
    git(partialParent, ['clone', '-q', '--filter=blob:none', '--no-checkout', '--no-single-branch', pathToFileURL(repo).href, partialRepo]);

    const partialSymRes = preadmitCandidate({
      repoRoot: partialRepo,
      baseSha: baseDisjoint,
      manifestDirs: ['sym-anc', 'sym-anc/sub'],
      candidate: { id: 'partial-sym', headSha: featHead },
    });
    expect(partialSymRes.verdict).toBe('dependency_drift');
    expect(partialSymRes.admissible).toBe(false);
    expect(partialSymRes.drifted_manifests).toEqual(['sym-anc', 'sym-anc/sub']);

    const partialFileRes = preadmitCandidate({
      repoRoot: partialRepo,
      baseSha: baseDisjoint,
      manifestDirs: ['file-anc', 'file-anc/deep'],
      candidate: { id: 'partial-file', headSha: featHead },
    });
    expect(partialFileRes.verdict).toBe('dependency_drift');
    expect(partialFileRes.admissible).toBe(false);
    expect(partialFileRes.drifted_manifests).toEqual(['file-anc', 'file-anc/deep']);

    const partialUnfetchedRes = preadmitCandidate({
      repoRoot: partialRepo,
      baseSha: baseUnfetchedBump,
      manifestDirs: ['vendor/unfetched', 'vendor/tree-oid'],
      candidate: { id: 'partial-gitlinks', headSha: featHead },
    });
    expect(partialUnfetchedRes.verdict).toBe('dependency_drift');
    expect(partialUnfetchedRes.admissible).toBe(false);
    expect(partialUnfetchedRes.drifted_manifests).toEqual(['vendor/tree-oid', 'vendor/unfetched']);

    // Missing (non-existent) ancestor dir produces no false drift; base adding a file at that path fails closed
    const missingAncClean = preadmitCandidate({
      repoRoot: partialRepo,
      baseSha: baseDisjoint,
      manifestDirs: ['nonexistent/sub'],
      candidate: { id: 'missing-anc', headSha: featHead },
    });
    expect(missingAncClean.verdict).toBe('mechanical_clean');
    expect(missingAncClean.drifted_manifests).toEqual([]);

    // Depth-grouped manifest paths also keep root 'bun.lock' invalid when manifestDirs includes both '.' and 'bun.lock'
    const dirCollisionIdx = path.join(makeTempDir('gstack-preadmit-idx-'), 'index');
    const dirCollisionEnv = { GIT_INDEX_FILE: dirCollisionIdx };
    git(repo, ['read-tree', anchor], dirCollisionEnv);
    git(repo, ['update-index', '--force-remove', 'bun.lock'], dirCollisionEnv);
    git(repo, ['update-index', '--add', '--cacheinfo', `100644,${nestedPkgBlob},bun.lock/package.json`], dirCollisionEnv);
    const dirCollisionTree = git(repo, ['write-tree'], dirCollisionEnv);
    const dirCollisionBase = git(repo, ['commit-tree', dirCollisionTree, '-p', anchor, '-m', 'replace bun.lock with dir'], dirCollisionEnv);
    const collisionRes = preadmitCandidate({
      repoRoot: repo,
      baseSha: dirCollisionBase,
      manifestDirs: ['.', 'bun.lock'],
      candidate: { id: 'depth-collision', headSha: featHead },
    });
    expect(collisionRes.verdict).toBe('dependency_drift');
    expect(collisionRes.drifted_manifests).toContain('bun.lock');
  });
});
