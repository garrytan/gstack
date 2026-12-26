/**
 * Issue #5161: pre-existing or mid-run untracked pure-cache artifacts
 * (__pycache__/, .pytest_cache/, .mypy_cache/, .ruff_cache/, .DS_Store,
 * Thumbs.db, root .bun/) must not create an expensive dead end between
 * gstack-wtree, commitRelease, and Step 16 route().
 *
 * Also proves strict tree-integrity negative controls: loose sourceless *.pyc
 * outside __pycache__/, untracked source files, POSIX backslash filenames,
 * staged renames into release metadata, subdirectory preflight calls, nested
 * repos named __pycache__, and tracked files under cache directories still
 * count and never bypass review.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isWtreeCachePath } from '../lib/wtree-cache';
import { lineOf, PREFLIGHT, RELEASE, shipFixture, type ShipFx } from './helpers/ship-bin-fixture';

setDefaultTimeout(120_000);

const BIN = path.dirname(RELEASE);
const WTREE = path.join(BIN, 'gstack-wtree');
const DOCS_CAND = path.join(BIN, 'gstack-docs-candidate');
const EVIDENCE = path.join(BIN, 'gstack-evidence');
const PREGATE = path.join(BIN, 'gstack-pregate');
const LANE = 'tests=printf " 3 pass\n 0 fail\nRan 3 tests across 1 file. [5.00ms]\n"';

const fixtures: ShipFx[] = [];
const fx = (...a: Parameters<typeof shipFixture>) => {
  const f = shipFixture(...a);
  fixtures.push(f);
  return f;
};
afterEach(() => {
  while (fixtures.length) fixtures.pop()!.cleanup();
});

const wtree = (f: ShipFx, args: string[] = []) => {
  const r = f.run(WTREE, args);
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
};

const snapshot = (f: ShipFx, name = 'post') => {
  const out = path.join(f.root, `${name}.json`);
  const r = f.run(DOCS_CAND, ['snapshot', '--out', out, '--audit-id', 'a1', '--mode', 'edit', '--base', 'main', '--docs', 'README.md']);
  expect(r.status, r.stderr).toBe(0);
  return out;
};

describe('isWtreeCachePath predicate', () => {
  test('matches deterministic tool/OS cache paths and rejects sourceless .pyc, backslash filenames, nested .bun, and lookalikes', () => {
    const yes = [
      '.bun',
      '.bun/cache/x',
      '__pycache__/a.cpython-312.pyc',
      'scripts/__pycache__/bench_v1_summary.cpython-310.pyc',
      '.pytest_cache/v/cache/nodeids',
      'sub/.pytest_cache/README.md',
      '.mypy_cache/3.12/mod.data.json',
      'pkg/.mypy_cache/x',
      '.ruff_cache/0.8/cache',
      'pkg/.ruff_cache/x',
      '.DS_Store',
      'scripts/.DS_Store',
      'Thumbs.db',
      'scripts/Thumbs.db',
      '__pycache__/\nweird.pyc',
      'scripts/__pycache__/a\nb.pyc',
    ];
    const no = [
      'Thumbs.db/real.ts',
      '.DS_Store/real.ts',
      'root.pyc',
      'scripts/sourceless.pyc',
      'scripts/sourceless.pyo',
      'notes\\__pycache__\\draft.ts',
      'pkg/.bun/x',
      'pkg/__pycache__/',
      'scripts/__pycache__',
      '__pycache__',
      'x__pycache__y/code.py',
      'scripts/foo.pyc/real.ts',
      'scripts/bench.py',
      'src/new-feature.ts',
      'notes.txt',
      '.DS_Store.bak',
      'myThumbs.db',
      '.github/workflows/ci.yml',
      '.gstack/ship-policy.json',
    ];
    for (const p of yes) expect([p, isWtreeCachePath(p)]).toEqual([p, true]);
    for (const p of no) expect([p, isWtreeCachePath(p)]).toEqual([p, false]);
  });
});

describe.skipIf(process.platform === 'win32')('issue #5161: untracked cache files in /ship preflight, wtree and finish', () => {
  // Exact 4-step reproduction from #5161:
  // 1. Repo without __pycache__/ in .gitignore has untracked scripts/__pycache__/bench_v1_summary.cpython-310.pyc
  // 2. Branch with a code change goes through review (reviewed = gstack-wtree), evidence, and docs snapshot
  // 3. Step 16 finish stops on the untracked cache path with actionable cache guidance
  // 4. Hiding via .git/info/exclude (or deleting it) and rerunning finish succeeds with behavior=0, DOCS: fresh, EVIDENCE: FRESH
  test('repro #5161: excluding or deleting untracked __pycache__/*.pyc after review lets finish pass', () => {
    for (const cleanupMode of ['exclude', 'delete'] as const) {
      const f = fx({ 'scripts/bench.py': 'print("v1")\n' }, { 'scripts/bench.py': 'print("v2")\n' });
      const cacheFile = 'scripts/__pycache__/bench_v1_summary.cpython-310.pyc';
      f.write({ [cacheFile]: 'bytecode\n' });

      const reviewedBase = f.git('merge-base', 'origin/main', 'HEAD').stdout.trim();
      const reviewed = wtree(f);
      const ev = f.run(EVIDENCE, ['run', '--label', 'tests', '--', 'printf " 3 pass\n 0 fail\nRan 3 tests across 1 file. [5.00ms]\n"']);
      expect(ev.status, ev.stderr).toBe(0);
      expect(f.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro']).status).toBe(0);
      const post = snapshot(f);

      const finishArgs = ['finish', '--base', 'main', '--reviewed-tree', reviewed, '--reviewed-base', reviewedBase, '--docs-post', post, '--lane', LANE];
      const blocked = f.run(RELEASE, finishArgs);
      expect(blocked.status).toBe(3);
      expect(blocked.stdout).toContain('uncommitted cache artifacts outside release metadata');
      expect(blocked.stdout).toContain(cacheFile);
      expect(blocked.stdout).toContain('.git/info/exclude');
      expect(blocked.stdout).toContain('no new /gstack-ship review is needed');

      if (cleanupMode === 'exclude') {
        fs.appendFileSync(path.join(f.work, '.git', 'info', 'exclude'), '/scripts/__pycache__/\n');
      } else {
        fs.rmSync(path.join(f.work, 'scripts', '__pycache__'), { recursive: true, force: true });
      }

      const ok = f.run(RELEASE, finishArgs);
      expect(ok.status, ok.stdout + ok.stderr).toBe(0);
      expect(lineOf(ok.stdout, 'DOCS')).toContain('fresh');
      expect(ok.stdout).toMatch(/^EVIDENCE: FRESH label=tests/m);
    }
  });

  test('commitRelease names both feature files and untracked cache artifacts when both are dirty', () => {
    const f = fx();
    const reviewedBase = f.git('merge-base', 'origin/main', 'HEAD').stdout.trim();
    const reviewed = wtree(f);
    const post = snapshot(f);
    f.write({
      'src/late.ts': 'export const late = 1;\n',
      'scripts/__pycache__/bench.cpython-310.pyc': 'bytecode\n',
    });

    const r = f.run(RELEASE, ['finish', '--base', 'main', '--reviewed-tree', reviewed, '--reviewed-base', reviewedBase, '--docs-post', post, '--lane', LANE]);
    expect(r.status).toBe(3);
    expect(r.stdout).toContain('uncommitted changes outside release metadata: src/late.ts');
    expect(r.stdout).toContain('scripts/__pycache__/bench.cpython-310.pyc');
    expect(r.stdout).toContain('.git/info/exclude');
  });

  test('commitRelease stops on a staged rename of a non-release file into release metadata (git mv README.md TODOS.md)', () => {
    const f = fx();
    const reviewedBase = f.git('merge-base', 'origin/main', 'HEAD').stdout.trim();
    const reviewed = wtree(f);
    const post = snapshot(f);
    const headBefore = f.git('rev-parse', 'HEAD').stdout.trim();

    expect(f.git('mv', 'README.md', 'TODOS.md').status).toBe(0);

    const r = f.run(RELEASE, ['finish', '--base', 'main', '--reviewed-tree', reviewed, '--reviewed-base', reviewedBase, '--docs-post', post, '--lane', LANE]);
    expect(r.status).toBe(3);
    expect(r.stdout).toContain('STOP: uncommitted changes outside release metadata: README.md');
    expect(f.git('rev-parse', 'HEAD').stdout.trim()).toBe(headBefore);
  });

  test('commitRelease handles a staged rename between two release metadata paths alongside unstaged VERSION bump', () => {
    const f = fx({ 'TODOS.md': '# TODOS\n' });
    const reviewedBase = f.git('merge-base', 'origin/main', 'HEAD').stdout.trim();
    const reviewed = wtree(f);
    expect(f.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro']).status).toBe(0);
    expect(f.git('mv', '-f', 'TODOS.md', 'CHANGELOG.md').status).toBe(0);
    f.write({ 'CHANGELOG.md': '# Changelog\n- Renamed and updated\n' });
    const post = snapshot(f);

    const ok = f.run(RELEASE, ['finish', '--base', 'main', '--reviewed-tree', reviewed, '--reviewed-base', reviewedBase, '--docs-post', post, '--lane', LANE]);
    expect(ok.status, ok.stdout + ok.stderr).toBe(0);
    expect(f.git('status', '--porcelain').stdout.trim()).toBe('');
    expect(fs.readFileSync(path.join(f.work, 'CHANGELOG.md'), 'utf8')).toContain('Renamed and updated');
    expect(f.git('show', '--name-status', '--format=', 'HEAD').stdout).toContain('VERSION');
  });

  test('commitRelease handles a worktree-only rename ( R via git add -N) between two release metadata paths', () => {
    const f = fx({ 'TODOS.md': '# TODOS line 1\n# TODOS line 2\n# TODOS line 3\n' });
    const reviewedBase = f.git('merge-base', 'origin/main', 'HEAD').stdout.trim();
    const reviewed = wtree(f);
    fs.renameSync(path.join(f.work, 'TODOS.md'), path.join(f.work, 'CHANGELOG.md'));
    expect(f.git('add', '-N', 'CHANGELOG.md').status).toBe(0);
    const post = snapshot(f);

    const ok = f.run(RELEASE, ['finish', '--base', 'main', '--reviewed-tree', reviewed, '--reviewed-base', reviewedBase, '--docs-post', post, '--lane', LANE]);
    expect(ok.status, ok.stdout + ok.stderr).toBe(0);
    expect(f.git('status', '--porcelain').stdout.trim()).toBe('');
    expect(f.git('ls-files', 'TODOS.md').stdout.trim()).toBe('');
    expect(f.git('ls-files', 'CHANGELOG.md').stdout.trim()).toBe('CHANGELOG.md');
  });

  test('preflight stops early on pre-existing untracked cache artifacts before review binds', () => {
    const f = fx({ 'scripts/bench.py': 'print("v1")\n' }, { 'scripts/bench.py': 'print("v2")\n' });
    f.write({ 'scripts/__pycache__/bench_v1_summary.cpython-310.pyc': 'bytecode\n' });

    const stopped = f.run(PREFLIGHT, ['--base', 'main']);
    expect(stopped.status).toBe(3);
    expect(lineOf(stopped.stdout, 'UNTRACKED_CACHE')).toContain('scripts/__pycache__/bench_v1_summary.cpython-310.pyc');
    expect(stopped.stdout).toContain('STOP: untracked cache artifacts in the working tree');
    expect(stopped.stdout).toContain('.gitignore');
    expect(stopped.stdout).toContain('.git/info/exclude');
    expect(stopped.stdout).not.toContain('MERGE:');

    fs.appendFileSync(path.join(f.work, '.git', 'info', 'exclude'), '/scripts/__pycache__/\n');
    const ok = f.run(PREFLIGHT, ['--base', 'main']);
    expect(ok.status, ok.stdout + ok.stderr).toBe(0);
    expect(ok.stdout).not.toContain('UNTRACKED_CACHE:');
  });

  test('preflight invoked from a subdirectory scans from repo root (nested .bun kept, sibling __pycache__ caught)', () => {
    const f = fx({ 'packages/api/index.ts': 'export const api = 1;\n' }, { 'packages/api/index.ts': 'export const api = 2;\n' });
    const subDir = path.join(f.work, 'packages', 'api');
    const runInSub = (args: string[]) => spawnSync(PREFLIGHT, args, {
      cwd: subDir,
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, HOME: f.root, GSTACK_HOME: f.state, GSTACK_STATE_ROOT: f.state, PATH: `${path.join(f.root, 'stub')}:${process.env.PATH}` },
    });

    // Nested packages/api/.bun/x must NOT be misclassified as root .bun when run from packages/api.
    f.write({ 'packages/api/.bun/x': 'nested\n' });
    const nested = runInSub(['--base', 'main']);
    expect(nested.status, nested.stdout + nested.stderr).toBe(0);
    expect(nested.stdout).not.toContain('UNTRACKED_CACHE:');
    expect(lineOf(nested.stdout, 'UNTRACKED')).toContain('packages/api/.bun/x');

    // Sibling scripts/__pycache__/a.pyc MUST still be caught when run from packages/api.
    f.write({ 'scripts/__pycache__/a.cpython-310.pyc': 'py\n' });
    const caught = runInSub(['--base', 'main']);
    expect(caught.status).toBe(3);
    expect(lineOf(caught.stdout, 'UNTRACKED_CACHE')).toContain('scripts/__pycache__/a.cpython-310.pyc');
  });

  test('preflight surfaces non-cache untracked files outside release metadata without blocking legitimate new source', () => {
    const f = fx({
      '.gstack/ship-policy.json': '{"changelog_fragments":{"dir":"changelog.d"},"min_gstack_version":"1.91.336.0"}\n',
      'changelog.d/README.md': 'Fragments.\n',
    });
    f.write({
      'src/new-feature.ts': 'export const feat = 1;\n',
      'changelog.d/feat.md': '- Add feature\n',
    });

    const r = f.run(PREFLIGHT, ['--base', 'main']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(lineOf(r.stdout, 'UNTRACKED')).toContain('src/new-feature.ts');
    expect(lineOf(r.stdout, 'UNTRACKED')).not.toContain('changelog.d/feat.md');
    expect(r.stdout).toContain('.git/info/exclude');
  });

  test('gstack-pregate strays flags __pycache__ and loose nested .pyc, ignores lookalikes, and respects strays.allow', () => {
    const f = fx({ '.gstack/pregate.json': JSON.stringify({ warn: [], dependencies: { '**': [] }, strays: { allow: ['scripts/allowed.pyc'] } }) + '\n', 'scripts/seed.py': 'pass\n' });
    f.write({
      'scripts/__pycache__/bench.cpython-310.pyc': 'x\n',
      'scripts/loose.pyc': 'y\n',
      'scripts/allowed.pyc': 'z\n',
      'scripts/foo.pyc/real.ts': 'export const ok = 1;\n',
    });

    const r = f.run(PREGATE, ['--base', 'main', '--stage', 'preflight', '--only', 'strays']);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('PREGATE_STRAYS');
    expect(r.stdout).toContain('scripts/__pycache__/bench.cpython-310.pyc');
    expect(r.stdout).toContain('scripts/loose.pyc');
    expect(r.stdout).not.toContain('scripts/allowed.pyc');
    expect(r.stdout).not.toContain('scripts/foo.pyc/real.ts');
  });
});
