/**
 * Issue #5161: pre-existing or mid-run untracked pure-cache artifacts
 * (__pycache__/, *.pyc, *.pyo, .pytest_cache/, .mypy_cache/, .ruff_cache/,
 * .DS_Store, Thumbs.db, root .bun/) must not create an expensive dead end
 * between gstack-wtree, commitRelease, and Step 16 route().
 *
 * Also proves strict tree-integrity negative controls: untracked source files
 * and tracked files under cache directories still count and never bypass review.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { collectLive } from '../lib/review-collect';
import { worktreeFingerprint } from '../lib/worktree-fingerprint';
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
  test('matches deterministic tool/OS cache paths and rejects source, nested .bun, and lookalikes', () => {
    const yes = [
      '.bun',
      '.bun/cache/x',
      '__pycache__/a.cpython-312.pyc',
      'scripts/__pycache__/bench_v1_summary.cpython-310.pyc',
      'scripts\\__pycache__\\bench.pyc',
      '.pytest_cache/v/cache/nodeids',
      'sub/.pytest_cache/README.md',
      '.mypy_cache/3.12/mod.data.json',
      'pkg/.mypy_cache/x',
      '.ruff_cache/0.8/cache',
      'pkg/.ruff_cache/x',
      'root.pyc',
      'scripts/mod.pyc',
      'scripts/mod.pyo',
      '.DS_Store',
      'scripts/.DS_Store',
      'Thumbs.db',
      'scripts/Thumbs.db',
    ];
    const no = [
      'pkg/.bun/x',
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
  test('repro #5161: excluding or deleting untracked __pycache__/*.pyc after review lets finish pass with behavior=0', () => {
    for (const cleanupMode of ['exclude', 'delete'] as const) {
      const f = fx({ 'scripts/bench.py': 'print("v1")\n' }, { 'scripts/bench.py': 'print("v2")\n' });
      const cacheFile = 'scripts/__pycache__/bench_v1_summary.cpython-310.pyc';
      f.write({ [cacheFile]: 'bytecode\n' });

      // Step 5 evidence, Step 11.5 reviewed tree, Step 12 version, Step 14.5 docs snapshot all run with the cache file present.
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
      expect(blocked.stdout).toContain('no new review is needed');

      if (cleanupMode === 'exclude') {
        fs.appendFileSync(path.join(f.work, '.git', 'info', 'exclude'), '/scripts/__pycache__/\n');
      } else {
        fs.rmSync(path.join(f.work, 'scripts', '__pycache__'), { recursive: true, force: true });
      }

      const ok = f.run(RELEASE, finishArgs);
      expect(ok.status, ok.stdout + ok.stderr).toBe(0);
      expect(lineOf(ok.stdout, 'ROUTE')).toMatch(/behavior=0 docs=0 metadata=\d+/);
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

  test('gstack-wtree, worktreeFingerprint and collectLive exclude deterministic untracked caches while keeping tracked files and non-cache paths', () => {
    const f = fx();
    const cleanTree = wtree(f);
    const cleanFp = worktreeFingerprint(f.work);
    expect(cleanFp.ok).toBe(true);

    f.write({
      '.bun/cache/x': 'bun\n',
      '__pycache__/root.cpython-312.pyc': 'py\n',
      'scripts/__pycache__/a.cpython-310.pyc': 'py\n',
      'scripts/loose.pyc': 'py\n',
      'scripts/loose.pyo': 'py\n',
      '.pytest_cache/v/cache/nodeids': '[]\n',
      'pkg/.mypy_cache/3.12/mod.data.json': '{}\n',
      'pkg/.ruff_cache/0.8/cache': 'x\n',
      '.DS_Store': 'mac\n',
      'scripts/.DS_Store': 'mac\n',
      'Thumbs.db': 'win\n',
      'scripts/Thumbs.db': 'win\n',
    });

    expect(wtree(f)).toBe(cleanTree);
    expect(wtree(f, ['--review'])).toBe(cleanTree);
    const afterCacheFp = worktreeFingerprint(f.work);
    expect(afterCacheFp.ok).toBe(true);
    if (cleanFp.ok && afterCacheFp.ok) expect(afterCacheFp.sha256).toBe(cleanFp.sha256);

    const live = collectLive(f.work, 'origin/main');
    expect(live.untracked).toEqual([]);
    expect(live.paths.some(p => isWtreeCachePath(p))).toBe(false);

    // Negative control 1: nested .bun/ still counts (only root .bun/ is excluded).
    f.write({ 'pkg/.bun/x': 'nested\n' });
    expect(wtree(f)).not.toBe(cleanTree);
    fs.rmSync(path.join(f.work, 'pkg', '.bun'), { recursive: true, force: true });
    expect(wtree(f)).toBe(cleanTree);

    // Negative control 2: directory named foo.pyc/ holding real source still counts.
    f.write({ 'scripts/foo.pyc/real.ts': 'export const r = 1;\n' });
    expect(wtree(f)).not.toBe(cleanTree);
    expect(collectLive(f.work, 'origin/main').untracked).toContain('scripts/foo.pyc/real.ts');
    fs.rmSync(path.join(f.work, 'scripts', 'foo.pyc'), { recursive: true, force: true });
    expect(wtree(f)).toBe(cleanTree);

    // Negative control 3: symlink literally named scripts/__pycache__ still counts.
    fs.rmSync(path.join(f.work, 'scripts', '__pycache__'), { recursive: true, force: true });
    fs.symlinkSync(path.join(f.work, 'src'), path.join(f.work, 'scripts', '__pycache__'));
    expect(wtree(f)).not.toBe(cleanTree);
    fs.unlinkSync(path.join(f.work, 'scripts', '__pycache__'));
    expect(wtree(f)).toBe(cleanTree);

    // Negative control 4: ignored __pycache__/ with a tracked file inside still fingerprints and tracks edits/deletes.
    f.write({ '.gitignore': '__pycache__/\n*.pyc\n' });
    f.git('add', '.gitignore');
    f.write({ 'scripts/__pycache__/tracked.pyc': 'v1\n' });
    f.git('add', '-f', 'scripts/__pycache__/tracked.pyc');
    f.git('commit', '-q', '-m', 'track pyc fixture under gitignored __pycache__');
    const trackedTree = wtree(f);
    const trackedFp = worktreeFingerprint(f.work);
    expect(trackedTree).not.toBe(cleanTree);
    f.write({ 'scripts/__pycache__/tracked.pyc': 'v2 edited\n' });
    expect(wtree(f)).not.toBe(trackedTree);
    const editedFp = worktreeFingerprint(f.work);
    if (trackedFp.ok && editedFp.ok) expect(editedFp.sha256).not.toBe(trackedFp.sha256);
    fs.rmSync(path.join(f.work, 'scripts', '__pycache__', 'tracked.pyc'));
    expect(wtree(f)).not.toBe(trackedTree);
  });

  test('negative controls: untracked .ts source excluded or deleted after review STILL fails finish with behavior=1', () => {
    for (const action of ['exclude', 'delete'] as const) {
      const f = fx();
      f.write({ 'src/untracked-helper.ts': 'export const secretCheck = () => true;\n' });
      const reviewedBase = f.git('merge-base', 'origin/main', 'HEAD').stdout.trim();
      const reviewed = wtree(f);
      const post = snapshot(f);

      const finishArgs = ['finish', '--base', 'main', '--reviewed-tree', reviewed, '--reviewed-base', reviewedBase, '--docs-post', post, '--lane', LANE];
      const uncommitted = f.run(RELEASE, finishArgs);
      expect(uncommitted.status).toBe(3);
      expect(uncommitted.stdout).toContain('STOP: uncommitted changes outside release metadata: src/untracked-helper.ts');

      if (action === 'exclude') {
        fs.appendFileSync(path.join(f.work, '.git', 'info', 'exclude'), '/src/untracked-helper.ts\n');
      } else {
        fs.rmSync(path.join(f.work, 'src', 'untracked-helper.ts'));
      }

      const blocked = f.run(RELEASE, finishArgs);
      expect(blocked.status).toBe(3);
      expect(lineOf(blocked.stdout, 'ROUTE')).toMatch(/behavior=1 /);
      expect(blocked.stdout).toContain('STOP: behavior, tests or build inputs changed since review (src/untracked-helper.ts)');
    }
  });

  test('negative control: editing a tracked file inside __pycache__/ after review STILL fails finish with behavior=1', () => {
    const f = fx({ 'scripts/__pycache__/fixture.pyc': 'v1\n' });
    const reviewedBase = f.git('merge-base', 'origin/main', 'HEAD').stdout.trim();
    const reviewed = wtree(f);
    const post = snapshot(f);

    f.write({ 'scripts/__pycache__/fixture.pyc': 'v2 tampered\n' });
    f.commit('edit tracked fixture pyc');

    const blocked = f.run(RELEASE, ['finish', '--base', 'main', '--reviewed-tree', reviewed, '--reviewed-base', reviewedBase, '--docs-post', post, '--lane', LANE]);
    expect(blocked.status).toBe(3);
    expect(lineOf(blocked.stdout, 'ROUTE')).toMatch(/behavior=1 /);
    expect(blocked.stdout).toContain('STOP: behavior, tests or build inputs changed since review (scripts/__pycache__/fixture.pyc)');
  });

  test('gstack-pregate strays flags untracked Python cache artifacts before review', () => {
    const f = fx({ '.gstack/pregate.json': JSON.stringify({ warn: [], dependencies: { '**': [] } }) + '\n' });
    f.write({ 'scripts/__pycache__/bench.cpython-310.pyc': 'x\n' });

    const r = f.run(PREGATE, ['--base', 'main', '--stage', 'preflight', '--only', 'strays']);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('PREGATE_STRAYS');
    expect(r.stdout).toContain('scripts/__pycache__/bench.cpython-310.pyc');
  });
});
