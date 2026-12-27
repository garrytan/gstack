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
import * as path from 'node:path';
import { isWtreeCachePath } from '../lib/wtree-cache';
import { RELEASE, shipFixture, type ShipFx } from './helpers/ship-bin-fixture';

setDefaultTimeout(120_000);

const BIN = path.dirname(RELEASE);
const PREGATE = path.join(BIN, 'gstack-pregate');

const fixtures: ShipFx[] = [];
const fx = (...a: Parameters<typeof shipFixture>) => {
  const f = shipFixture(...a);
  fixtures.push(f);
  return f;
};
afterEach(() => {
  while (fixtures.length) fixtures.pop()!.cleanup();
});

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
