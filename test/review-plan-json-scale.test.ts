/**
 * Scale and schema-compatibility regressions for gstack-review-plan --json,
 * --json-out, gstack-review-dispatch, and gstack-ship-preflight on PRs touching
 * tens/hundreds of thousands of review_exclude_paths files.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import type { PathLines } from '../lib/review-depth';
import { compactPlanPaths } from '../lib/review-plan-json';
import { REVIEW_EXCLUDE_KEY_VERSION } from '../lib/ship-policy';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN_DIR = path.join(ROOT, 'bin');
const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

function makeScaleRepo(excludedCount: number, withPolicy: boolean): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-plan-scale-'));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'review-plan-scale-state-'));
  dirs.push(dir, state);
  const git = (args: string[], input?: string) => {
    const r = spawnSync('git', args, { cwd: dir, input, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout;
  };
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'commit.gpgsign', 'false']);

  const policy = JSON.stringify({
    review_exclude_paths: ['docs/benchmarks/**/trials/**'],
    min_gstack_version: REVIEW_EXCLUDE_KEY_VERSION,
  }) + '\n';
  const blobs: Array<[number, string]> = [
    [1, policy],
    [2, '{"turn":1,"status":"ok"}\n'],
    [3, 'export const v = 1;\n'],
    [4, 'export const v = 2;\nexport const next = 3;\n'],
    [5, 'export const removedBillingUsd = 100;\n'],
    [6, 'export const spendCapUsd = 25;\n'],
    [7, '# Repo\n'],
  ];

  const chunks: string[] = [];
  for (const [mark, body] of blobs) {
    chunks.push(`blob\nmark :${mark}\ndata ${Buffer.byteLength(body, 'utf8')}\n${body}\n`);
  }
  chunks.push('commit refs/heads/main\nmark :10\ncommitter Test <test@example.com> 1700000000 +0000\ndata 4\nbase\n');
  if (withPolicy) chunks.push('M 100644 :1 .gstack/ship-policy.json\n');
  chunks.push('M 100644 :3 src/app.ts\n');
  chunks.push('M 100644 :7 README.md\n');
  chunks.push('M 100644 :5 docs/benchmarks/run-000/trials/kept_deleted_billing.ts\n');
  for (let i = 0; i < excludedCount; i++) {
    chunks.push(`M 100644 :2 docs/benchmarks/run-${String(i % 100).padStart(3, '0')}/trials/trial-${String(i).padStart(6, '0')}/session-transcript.jsonl\n`);
  }
  chunks.push('\ncommit refs/heads/feat\nmark :11\ncommitter Test <test@example.com> 1700000001 +0000\ndata 4\nfeat\nfrom :10\ndeleteall\n');
  if (withPolicy) chunks.push('M 100644 :1 .gstack/ship-policy.json\n');
  chunks.push('M 100644 :4 src/app.ts\n');
  chunks.push('M 100644 :7 README.md\n');
  chunks.push('M 100644 :6 docs/benchmarks/run-000/trials/kept_added_guard.ts\n');
  chunks.push('\ndone\n');

  git(['fast-import', '--quiet'], chunks.join(''));
  const origin = fs.mkdtempSync(path.join(os.tmpdir(), 'review-plan-scale-origin-'));
  dirs.push(origin);
  spawnSync('git', ['init', '-q', '--bare', origin], { encoding: 'utf8', timeout: 30_000 });
  git(['remote', 'add', 'origin', origin]);
  git(['push', '-q', 'origin', 'main']);
  git(['checkout', '-q', 'feat']);
  const env = { ...process.env, GSTACK_STATE_ROOT: state };
  return { dir, env };
}

describe('lib/review-plan-json 258k-path compaction scale', () => {
  // Value: protects=gstack-review-plan --json stays tiny when 258k+ paths are excluded instead of blowing past 64 MiB ENOBUFS;
  //   fails_when=excluded paths are serialized 3x into per_path, paths, and deleted; seam=lib/review-plan-json.ts
  test('compacts 258,894 synthetic paths (258,779 excluded) from >64 MiB down to <64 KB while keeping exact counts and all included paths', () => {
    const EXCLUDED = 258_779;
    const INCLUDED = 115;
    const perPath: PathLines[] = [];
    const paths: string[] = [];
    const deleted: string[] = [];
    const excluded = new Set<string>();

    for (let i = 0; i < EXCLUDED; i++) {
      const p = `docs/benchmarks/run-${String(i % 250).padStart(3, '0')}-archive/trials/trial-case-${String(i).padStart(6, '0')}/session-transcript-events-attempt-01.jsonl`;
      perPath.push({ path: p, lines: 12, binary: false });
      paths.push(p);
      deleted.push(p);
      excluded.add(p);
    }
    for (let i = 0; i < INCLUDED; i++) {
      const p = `src/module-${String(i).padStart(3, '0')}.ts`;
      perPath.push({ path: p, lines: 5, binary: false });
      paths.push(p);
      deleted.push(p);
    }

    const fullBytes = Buffer.byteLength(JSON.stringify({ per_path: perPath, paths, deleted }));
    expect(fullBytes).toBeGreaterThan(64 * 1024 * 1024);

    const t0 = Date.now();
    const compacted = compactPlanPaths({
      perPath,
      paths,
      deleted,
      stampOnly: [],
      drawings: [],
      executables: [],
      consumed: 'all',
      excluded,
    });
    expect(Date.now() - t0).toBeLessThan(2_000);

    const compactBytes = Buffer.byteLength(JSON.stringify(compacted));
    expect(compactBytes).toBeLessThan(64 * 1024);
    expect(compacted.paths).toHaveLength(INCLUDED);
    expect(compacted.per_path).toHaveLength(INCLUDED);
    expect(compacted.deleted).toHaveLength(INCLUDED);
    expect(compacted.path_counts).toEqual({
      total: EXCLUDED + INCLUDED,
      included: INCLUDED,
      excluded: EXCLUDED,
      deleted_total: EXCLUDED + INCLUDED,
      deleted_included: INCLUDED,
      deleted_excluded: EXCLUDED,
    });

    // Negative control: without an active exclusion, every path stays intact.
    const uncompacted = compactPlanPaths({
      perPath: perPath.slice(-INCLUDED),
      paths: paths.slice(-INCLUDED),
      deleted: deleted.slice(-INCLUDED),
      stampOnly: ['package.json'],
      drawings: ['docs/a.svg'],
      executables: ['bin/x'],
      consumed: ['data/used.json'],
      excluded: null,
    });
    expect(uncompacted.paths).toHaveLength(INCLUDED);
    expect(uncompacted.per_path).toHaveLength(INCLUDED);
    expect(uncompacted.deleted).toHaveLength(INCLUDED);
    expect(uncompacted.stamp_only).toEqual(['package.json']);
    expect(uncompacted.drawings).toEqual(['docs/a.svg']);
    expect(uncompacted.executables).toEqual(['bin/x']);
    expect(uncompacted.consumed).toEqual(['data/used.json']);
    expect(uncompacted.path_counts.excluded).toBe(0);
  });
});

describe.skipIf(process.platform === 'win32')('gstack-review-plan --json, --json-out, dispatch, and preflight on 10k excluded files', () => {
  // Value: protects=end-to-end --json omits 10k excluded paths while preserving kept code, risk/targeted classes, exact counts,
  //   --json-out file output from subdirectories, review-dispatch pass, and ship-preflight RUNTIME_LINES;
  //   fails_when=excluded paths inflate --json or kept files lose risk/targeted classification; seam=bin/gstack-review-plan + dispatch + preflight
  test('omits 10,000 excluded deleted paths from --json while preserving kept files, risk/targeted signals, and caller compatibility', () => {
    const EXCLUDED = 10_000;
    const { dir, env } = makeScaleRepo(EXCLUDED, true);

    const plan = spawnSync(process.execPath, [...bunIsolationArgs(), path.join(BIN_DIR, 'gstack-review-plan'), '--base', 'main', '--json'], {
      cwd: dir, encoding: 'utf8', env, timeout: 90_000, maxBuffer: 16 * 1024 * 1024,
    });
    expect(plan.status, plan.stderr).toBe(0);
    // Uncompacted 10k paths x3 would exceed 2.5 MB; compacted stays tiny (<50 KB).
    expect(Buffer.byteLength(plan.stdout, 'utf8')).toBeLessThan(50 * 1024);

    const j = JSON.parse(plan.stdout);
    expect(j.paths.sort()).toEqual([
      'docs/benchmarks/run-000/trials/kept_added_guard.ts',
      'docs/benchmarks/run-000/trials/kept_deleted_billing.ts',
      'src/app.ts',
    ]);
    expect(j.per_path.map((e: PathLines) => e.path).sort()).toEqual(j.paths.sort());
    expect(j.deleted).toEqual(['docs/benchmarks/run-000/trials/kept_deleted_billing.ts']);
    expect(j.path_counts).toEqual({
      total: EXCLUDED + 3,
      included: 3,
      excluded: EXCLUDED,
      deleted_total: EXCLUDED + 1,
      deleted_included: 1,
      deleted_excluded: EXCLUDED,
    });
    expect(j.review_exclude.state).toBe('active');
    expect(j.review_exclude.excluded).toBe(EXCLUDED);
    expect(j.review_exclude.kept).toBe(2);
    expect(j.risk).toContain('money');
    expect(j.targeted.classes).toContain('money');
    expect(j.class).toBe('gate');
    expect(j.depth).toBe('full');

    // --json-out writes the JSON to a file (resolved relative to caller cwd before chdir to repo root) and leaves stdout empty.
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-json-out-'));
    dirs.push(outDir);
    const relOut = path.relative(path.join(dir, 'src'), path.join(outDir, 'nested', 'plan.json'));
    const byFile = spawnSync(process.execPath, [...bunIsolationArgs(), path.join(BIN_DIR, 'gstack-review-plan'), '--base', 'main', '--json-out', relOut], {
      cwd: path.join(dir, 'src'), encoding: 'utf8', env, timeout: 90_000,
    });
    expect(byFile.status, byFile.stderr).toBe(0);
    expect(byFile.stdout).toBe('');
    const written = JSON.parse(fs.readFileSync(path.join(outDir, 'nested', 'plan.json'), 'utf8'));
    expect(written.path_counts).toEqual(j.path_counts);
    expect(written.paths).toEqual(j.paths);

    // Usage error when --json-out lacks a path.
    const badOut = spawnSync(process.execPath, [...bunIsolationArgs(), path.join(BIN_DIR, 'gstack-review-plan'), '--base', 'main', '--json-out'], {
      cwd: dir, encoding: 'utf8', env, timeout: 30_000,
    });
    expect(badOut.status).toBe(2);

    // Caller 1: gstack-review-dispatch pass succeeds via --json-out and stages readers.
    const dispatchOut = path.join(outDir, 'pass-p1');
    const disp = spawnSync(process.execPath, [...bunIsolationArgs(), path.join(BIN_DIR, 'gstack-review-dispatch'), 'pass', '--base', 'main', '--out', dispatchOut, '--pass', 'scale-p1'], {
      cwd: dir, encoding: 'utf8', env, timeout: 120_000,
    });
    expect(disp.status, disp.stdout + disp.stderr).toBe(0);
    expect(disp.stdout).toMatch(/^MANIFEST: file=.* pass=scale-p1 readers=[1-9]/m);

    // Caller 2: gstack-ship-preflight reports exact RUNTIME_LINES matching plan.runtime_lines.
    const pref = spawnSync(process.execPath, [...bunIsolationArgs(), path.join(BIN_DIR, 'gstack-ship-preflight'), '--base', 'main'], {
      cwd: dir, encoding: 'utf8', env, timeout: 120_000,
    });
    expect(pref.stdout).toContain(`RUNTIME_LINES: ${j.runtime_lines} `);
  }, 180_000);

  // Value: protects=normal PRs without active review_exclude_paths preserve full paths/per_path/deleted unchanged;
  //   fails_when=compaction drops paths when no exclusion is active; seam=bin/gstack-review-plan --json
  test('preserves all paths, per_path, and deleted unchanged on normal PRs without review_exclude_paths', () => {
    const { dir, env } = makeScaleRepo(5, false);
    const plan = spawnSync(process.execPath, [...bunIsolationArgs(), path.join(BIN_DIR, 'gstack-review-plan'), '--base', 'main', '--gate-tagged', '0', '--json'], {
      cwd: dir, encoding: 'utf8', env, timeout: 60_000,
    });
    expect(plan.status, plan.stderr).toBe(0);
    const j = JSON.parse(plan.stdout);
    expect(j.review_exclude).toBeUndefined();
    expect(j.paths).toHaveLength(8);
    expect(j.per_path).toHaveLength(8);
    expect(j.deleted).toHaveLength(6);
    expect(j.path_counts).toEqual({
      total: 8,
      included: 8,
      excluded: 0,
      deleted_total: 6,
      deleted_included: 6,
      deleted_excluded: 0,
    });
  }, 60_000);
});
