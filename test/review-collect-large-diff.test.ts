/**
 * Streaming large-diff collection and up-front review_exclude_paths deferral for gstack-review-plan /
 * lib/review-collect.ts (plus targetedPatchId and gate-diff streaming).
 *
 * Ensures pure-deletion diffs past a pipe maxBuffer complete without ENOBUFS (SPAWN_OUTPUT_INCOMPLETE),
 * produce identical hunk/line metadata to standard diffs, preserve kept files, renames, binary files,
 * and submodules, and fail closed on git errors.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { gitDiffInParts, gitDiffLines, gitDiffPatchId } from '../lib/diff-parts';
import { createCandidateScanner, EMPTY_PROJECT_CONFIG, scanCandidate } from '../lib/gate-diff/index';
import { diffRangePaths, diffRangeStream, diffWorkingTreePaths, diffWorkingTreeStream, parseUnifiedDiff } from '../lib/gate-diff/git';
import { collectCommit, collectLive, hydrateRemoved } from '../lib/review-collect';
import { depthOfCommitInput } from '../lib/review-depth';
import { reviewExclude } from '../lib/review-exclude';
import { targetedClasses, targetedPatchId } from '../lib/review-targeted';
import { REVIEW_EXCLUDE_KEY_VERSION } from '../lib/ship-policy-keys';
import { spawnSync } from '../lib/spawn-sync';

const BIN_DIR = path.resolve(import.meta.dir, '..', 'bin');
const dirs: string[] = [];
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });

const EMPTY_CONFIG = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rc-large-cfg-')), 'config');
fs.writeFileSync(EMPTY_CONFIG, '');
afterAll(() => fs.rmSync(path.dirname(EMPTY_CONFIG), { recursive: true, force: true }));
const cleanEnv = (extra: Record<string, string> = {}) => ({
  ...process.env,
  GIT_CONFIG_GLOBAL: EMPTY_CONFIG,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 't@example.test',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 't@example.test',
  ...extra,
});

function makeRepo(baseFiles: Record<string, string | Buffer>) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rc-large-')));
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rc-large-home-')));
  const stateRoot = path.join(home, '.gstack');
  dirs.push(dir, home);
  const env = cleanEnv({ HOME: home, GSTACK_HOME: stateRoot, GSTACK_STATE_ROOT: stateRoot });
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', env, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const write = (files: Record<string, string | Buffer | null>) => {
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(dir, rel);
      if (body === null) { fs.rmSync(full, { force: true }); continue; }
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body);
    }
  };
  git('init', '-q', '-b', 'main');
  git('config', 'commit.gpgsign', 'false');
  write({ 'README.md': '# repo\n', ...baseFiles });
  git('add', '-A');
  git('commit', '-qm', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  git('checkout', '-qb', 'feat');
  const commit = (files: Record<string, string | Buffer | null>, msg = 'feat') => {
    write(files);
    git('add', '-A');
    git('commit', '-qm', msg);
    return git('rev-parse', 'HEAD');
  };
  return { dir, env, git, write, commit, baseSha };
}

describe('streaming large pure-deletion diffs without ENOBUFS', () => {
  // Value: protects=a pure-deletion diff exceeding a pipe maxBuffer completes in collectCommit, collectLive,
  //   targetedPatchId, and gate-diff streaming with identical metadata across chunk boundaries; fails_when=readDiff,
  //   targetedPatchId, or gate-diff hits ENOBUFS or loses lines/paths/renames/binaries/stampOnly across chunks;
  //   seam=collectCommit, collectLive, targetedPatchId, diffWorkingTreeStream on a multi-MB fixture repo
  test('pure deletions past pipe maxBuffer produce identical metadata across chunk sizes, renames, binaries, and stamps', () => {
    const trialRow = JSON.stringify({ id: 1, text: 'a'.repeat(500), note: 'caf\u00e9' }) + '\n';
    const trialBody = trialRow.repeat(120); // ~64 KB each
    const trials: Record<string, string | Buffer> = {};
    for (let i = 0; i < 40; i++) trials[`docs/benchmarks/run-1/trials/trial-${String(i).padStart(3, '0')}.jsonl`] = trialBody;
    const hasQuoted = process.platform !== 'win32';
    const r = makeRepo({
      ...trials,
      'docs/caf\u00e9/old.txt': 'line one\nline two\n',
      ...(hasQuoted ? { 'docs/my "quoted" file.txt': 'quoted old\n' } : {}),
      'src/app.ts': 'export const x = 1;\nexport const y = 2;\n',
      'src/before.ts': 'export const moved = true;\n',
      'package.json': '{\n  "name": "demo",\n  "version": "1.0.0"\n}\n',
      'sub/package.json': '{\n  "name": "sub",\n  "version": "1.0.0"\n}\n',
      'assets/pic.bin': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]),
    });

    const edits: Record<string, string | Buffer | null> = {
      'docs/caf\u00e9/old.txt': null,
      ...(hasQuoted ? { 'docs/my "quoted" file.txt': null } : {}),
      'src/app.ts': 'export const x = 1;\nexport const y = 3;\nexport const z = 4;\n',
      'src/before.ts': null,
      'src/after.ts': 'export const moved = true;\n',
      'src/new.ts': 'export const fresh = 42;\n',
      'package.json': '{\n  "name": "demo",\n  "version": "1.0.1"\n}\n',
      'sub/package.json': '{\n  "name": "sub",\n  "version": "1.0.1",\n  "private": true\n}\n',
      'assets/pic.bin': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x09, 0x0a]),
    };
    for (const k of Object.keys(trials)) edits[k] = null;
    const head = r.commit(edits, 'archive trials and edit app');

    // Confirm a piped spawnSync with a smaller maxBuffer hits ENOBUFS (SPAWN_OUTPUT_INCOMPLETE) on this exact diff.
    const piped = spawnSync('git', ['-c', 'core.quotePath=false', 'diff', '-U0', '--no-color', '--no-ext-diff', '--no-renames', r.baseSha, head], {
      cwd: r.dir, encoding: 'utf8', env: r.env, timeout: 60_000, maxBuffer: 512 * 1024,
    });
    expect(piped.status).toBeNull();
    expect((piped.error as NodeJS.ErrnoException | undefined)?.code).toBe('ENOBUFS');
    expect(piped.stderr).toContain('SPAWN_OUTPUT_INCOMPLETE');

    const standard = collectCommit(r.dir, r.baseSha, head);
    const tinyChunks = collectCommit(r.dir, r.baseSha, head, { diffChunkBytes: 257 });
    const live = collectLive(r.dir, 'main', { diffChunkBytes: 509 });

    expect(standard.errors).toEqual([]);
    expect(tinyChunks.errors).toEqual([]);
    expect(live.errors).toEqual([]);
    expect(tinyChunks.perPath).toEqual(standard.perPath);
    expect(tinyChunks.deleted).toEqual(standard.deleted);
    expect(tinyChunks.created).toEqual(standard.created);
    expect(tinyChunks.stampOnly).toEqual(['package.json']);
    expect(standard.stampOnly).toEqual(['package.json']);
    expect(tinyChunks.added).toEqual(standard.added);
    expect(tinyChunks.removed).toEqual(standard.removed);
    expect(live.perPath).toEqual(standard.perPath);
    expect(live.deleted).toEqual(standard.deleted);
    expect(live.created).toEqual(standard.created);
    expect(live.stampOnly).toEqual(standard.stampOnly);
    expect(live.added).toEqual(standard.added);
    expect(live.removed).toEqual(standard.removed);
    expect(standard.deleted.length).toBe(hasQuoted ? 43 : 42);
    expect(standard.removed['docs/caf\u00e9/old.txt']).toEqual(['line one', 'line two']);
    if (hasQuoted) expect(standard.removed['docs/my "quoted" file.txt']).toEqual(['quoted old']);
    expect(standard.added['docs/caf\u00e9/old.txt']).toEqual([]);
    expect(standard.added['src/app.ts']).toEqual(['export const y = 3;', 'export const z = 4;']);
    expect(standard.removed['src/app.ts']).toEqual(['export const y = 2;']);
    expect(standard.created).toContain('src/new.ts');
    expect(standard.created).toContain('src/after.ts');
    expect('assets/pic.bin' in standard.added).toBe(false);
    expect(standard.perPath.find(e => e.path === 'assets/pic.bin')).toEqual({ path: 'assets/pic.bin', lines: 0, binary: true });

    // targetedPatchId matches git patch-id without pipe ENOBUFS.
    const pid = targetedPatchId(r.dir, r.baseSha);
    expect(pid).toMatch(/^[0-9a-f]{40}$/);

    // gate-diff streaming matches independent parseUnifiedDiff + scanCandidate exactly.
    const rawPatch = spawnSync('git', ['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '-U0', r.baseSha, head], {
      cwd: r.dir, encoding: 'utf8', env: r.env, timeout: 60_000, maxBuffer: 64 * 1024 * 1024,
    });
    expect(rawPatch.status).toBe(0);
    const independent = scanCandidate({ commits: [], project: EMPTY_PROJECT_CONFIG, specIsTestPath: false, candidate: 'c', artifact: '/tmp/a', files: parseUnifiedDiff(rawPatch.stdout) });
    const baseInput = { commits: [], project: EMPTY_PROJECT_CONFIG, specIsTestPath: false, candidate: 'c', artifact: '/tmp/a' };
    const streamed = createCandidateScanner({ ...baseInput, allPaths: diffWorkingTreePaths(r.baseSha, r.dir) });
    diffWorkingTreeStream(r.baseSha, r.dir, streamed.addFile);
    expect(streamed.finish()).toEqual(independent);
    const streamedRange = createCandidateScanner({ ...baseInput, allPaths: diffRangePaths(r.baseSha, head, r.dir) });
    diffRangeStream(r.baseSha, head, r.dir, streamedRange.addFile);
    expect(streamedRange.finish()).toEqual(independent);
  }, 60_000);
});

describe('up-front review_exclude_paths deferral with exact hydration for kept files', () => {
  // Value: protects=deferExcludedDeletes skips reading removed lines of excluded pure deletions while keeping exact
  //   behavior for kept code, named-by-code data, added secrets, executables, binaries, and fallback; fails_when=a kept
  //   deleted file under an excluded glob loses its risk signal, or reviewExclude marks deferred deletes unseen;
  //   seam=collectCommit/collectLive + reviewExclude + hydrateRemoved + gstack-review-plan CLI
  test('excluded pure deletions are deferred; kept code, referenced data, added lines, and fallback stay exact', () => {
    const policy = JSON.stringify({
      review_exclude_paths: ['docs/benchmarks/**/trials/**'],
      min_gstack_version: REVIEW_EXCLUDE_KEY_VERSION,
    }) + '\n';
    const r = makeRepo({
      '.gstack/ship-policy.json': policy,
      'src/loader.ts': "export const ref = 'docs/benchmarks/run-1/trials/referenced.json';\n",
      'docs/benchmarks/run-1/trials/t0.jsonl': '{"trial":0}\n'.repeat(200),
      'docs/benchmarks/run-1/trials/t1.jsonl': '{"trial":1}\n'.repeat(200),
      'docs/benchmarks/run-1/trials/secret_guard.ts': 'export const spend_cap = 25;\n',
      'docs/benchmarks/run-1/trials/referenced.json': '{"spend_cap": 50}\n',
      'docs/benchmarks/run-1/trials/blob.bin': Buffer.from([0x00, 0x01, 0x02, 0x03]),
      'src/app.ts': 'export const v = 1;\n',
    });

    const head = r.commit({
      'docs/benchmarks/run-1/trials/t0.jsonl': null,
      'docs/benchmarks/run-1/trials/t1.jsonl': null,
      'docs/benchmarks/run-1/trials/secret_guard.ts': null,
      'docs/benchmarks/run-1/trials/referenced.json': null,
      'docs/benchmarks/run-1/trials/blob.bin': null,
      'docs/benchmarks/run-1/trials/added.json': '{"note": "ok"}\n',
      'src/app.ts': 'export const v = 2;\n',
    }, 'mixed excluded deletions and kept files');

    const full = collectCommit(r.dir, r.baseSha, head);
    const deferred = collectCommit(r.dir, r.baseSha, head, { deferExcludedDeletes: true });

    expect(full.errors).toEqual([]);
    expect(deferred.errors).toEqual([]);
    expect(deferred.perPath).toEqual(full.perPath);
    expect(deferred.deleted).toEqual(full.deleted);
    expect(deferred.added).toEqual(full.added);
    // Excluded plain deletions and kept plain deletions were deferred before reviewExclude ran.
    expect(deferred.deferredRemoved).toEqual([
      'docs/benchmarks/run-1/trials/referenced.json',
      'docs/benchmarks/run-1/trials/secret_guard.ts',
      'docs/benchmarks/run-1/trials/t0.jsonl',
      'docs/benchmarks/run-1/trials/t1.jsonl',
    ]);
    expect(deferred.removed['docs/benchmarks/run-1/trials/t0.jsonl']).toBeUndefined();
    expect(deferred.removed['src/app.ts']).toEqual(['export const v = 1;']);

    const fullExcl = reviewExclude({ root: r.dir, baseSha: r.baseSha, ref: 'main', mergeBase: full.mergeBase!, head, perPath: full.perPath, added: full.added, classRoot: full.root ?? [], gateTagged: new Set(), context: 'test' });
    const defExcl = reviewExclude({ root: r.dir, baseSha: r.baseSha, ref: 'main', mergeBase: deferred.mergeBase!, head, perPath: deferred.perPath, added: deferred.added, classRoot: deferred.root ?? [], gateTagged: new Set(), context: 'test' });
    expect(defExcl).toEqual(fullExcl);
    expect(defExcl.state).toBe('active');
    if (defExcl.state !== 'active') throw new Error('expected active exclusion');
    expect(defExcl.excluded.has('docs/benchmarks/run-1/trials/t0.jsonl')).toBe(true);
    expect(defExcl.excluded.has('docs/benchmarks/run-1/trials/t1.jsonl')).toBe(true);
    expect(defExcl.excluded.has('docs/benchmarks/run-1/trials/secret_guard.ts')).toBe(false);
    expect(defExcl.excluded.has('docs/benchmarks/run-1/trials/referenced.json')).toBe(false);

    // Hydrate only non-excluded deferred paths: kept files get exact removed lines, excluded trials stay unhydrated.
    expect(hydrateRemoved(r.dir, [deferred.mergeBase!, head], deferred, defExcl.excluded)).toBe(true);
    expect(deferred.deferredRemoved).toEqual([]);
    expect(deferred.removed['docs/benchmarks/run-1/trials/secret_guard.ts']).toEqual(full.removed['docs/benchmarks/run-1/trials/secret_guard.ts']);
    expect(deferred.removed['docs/benchmarks/run-1/trials/referenced.json']).toEqual(full.removed['docs/benchmarks/run-1/trials/referenced.json']);
    expect(deferred.removed['docs/benchmarks/run-1/trials/t0.jsonl']).toBeUndefined();
    expect(deferred.removed['docs/benchmarks/run-1/trials/t1.jsonl']).toBeUndefined();

    // Downstream classification and targeted classes match full collection identically.
    const fullDepth = depthOfCommitInput({ ...full, gateTagged: 0, excluded: defExcl.excluded });
    const defDepth = depthOfCommitInput({ ...deferred, gateTagged: 0, excluded: defExcl.excluded });
    expect(defDepth).toEqual(fullDepth);
    expect(defDepth.risk).toContain('money');
    const fullTarg = targetedClasses({ ...full, scope: {}, gateTagged: 0, excluded: defExcl.excluded });
    const defTarg = targetedClasses({ ...deferred, scope: {}, gateTagged: 0, excluded: defExcl.excluded });
    expect(defTarg).toEqual(fullTarg);
    expect(defTarg.classes).toContain('money');

    // Negative control: with no active exclusion (fallback), hydrateRemoved hydrates every deferred path.
    const noActive = collectCommit(r.dir, r.baseSha, head, { deferExcludedDeletes: true });
    expect(hydrateRemoved(r.dir, [noActive.mergeBase!, head], noActive, undefined)).toBe(true);
    expect(noActive.removed).toEqual(full.removed);

    // End-to-end gstack-review-plan CLI succeeds and detects the kept money risk.
    const plan = spawnSync(process.execPath, [...bunIsolationArgs(), path.join(BIN_DIR, 'gstack-review-plan'), '--base', 'main', '--json'], {
      cwd: r.dir, encoding: 'utf8', env: r.env, timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
    });
    expect(plan.status, plan.stderr).toBe(0);
    const parsed = JSON.parse(plan.stdout);
    expect(parsed.risk).toContain('money');
    expect(parsed.targeted.classes).toContain('money');
    expect(parsed.review_exclude.excluded).toBe(4);
    expect(parsed.review_exclude.kept).toBe(2);
    expect(parsed.targeted.targeted_patch_id).toMatch(/^[0-9a-f]{40}$/);
  }, 60_000);

  // Value: protects=submodule changes (mode 160000) under review_exclude_paths are never deferred and preserve exact
  //   Subproject commit diff lines and link keep reason; fails_when=a deleted submodule is dropped from -U0; seam=collectCommit
  test('submodule diffs under review_exclude_paths are never deferred and match full collection', () => {
    const sub = makeRepo({ 'mod.txt': 'v1\n' });
    const policy = JSON.stringify({
      review_exclude_paths: ['vendor/**'],
      min_gstack_version: REVIEW_EXCLUDE_KEY_VERSION,
    }) + '\n';
    const r = makeRepo({ '.gstack/ship-policy.json': policy, 'vendor/data.json': '{"a":1}\n' });
    r.git('checkout', '-q', 'main');
    r.git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub.dir.replace(/\\/g, '/'), 'vendor/submod');
    r.git('commit', '-qm', 'add submodule on main');
    const baseSha = r.git('rev-parse', 'HEAD');
    r.git('checkout', '-qB', 'feat', baseSha);
    r.git('rm', '-q', 'vendor/submod', 'vendor/data.json');
    r.git('commit', '-qm', 'remove submodule and data');
    const head = r.git('rev-parse', 'HEAD');

    const full = collectCommit(r.dir, baseSha, head);
    const deferred = collectCommit(r.dir, baseSha, head, { deferExcludedDeletes: true });
    expect(full.errors).toEqual([]);
    expect(deferred.errors).toEqual([]);
    expect(deferred.deferredRemoved).toEqual(['vendor/data.json']);
    expect(deferred.removed['vendor/submod']).toEqual(full.removed['vendor/submod']);
    expect(deferred.removed['vendor/submod']?.[0]).toMatch(/^Subproject commit [0-9a-f]+$/);
    const excl = reviewExclude({ root: r.dir, baseSha, ref: 'main', mergeBase: deferred.mergeBase!, head, perPath: deferred.perPath, added: deferred.added, classRoot: deferred.root ?? [], gateTagged: new Set(), context: 'test' });
    expect(excl.state).toBe('active');
    if (excl.state === 'active') expect(excl.kept).toContainEqual({ path: 'vendor/submod', reason: 'link' });
  }, 60_000);
});

describe('fail-closed git error handling in streamed readDiff and hydrateRemoved', () => {
  // Value: protects=a git diff -U0 failure fails closed with numstat_failed in collectCommit, collectLive, and
  //   gstack-review-plan rather than returning an empty diff; fails_when=a non-zero exit from gitDiffLines is swallowed;
  //   seam=git shim on PATH that fails only on diff -U0
  test.skipIf(process.platform === 'win32')('non-zero git exit on diff -U0 fails closed in collectCommit, collectLive, hydrateRemoved, and gstack-review-plan', () => {
    const policy = JSON.stringify({
      review_exclude_paths: ['docs/benchmarks/**'],
      min_gstack_version: REVIEW_EXCLUDE_KEY_VERSION,
    }) + '\n';
    const r = makeRepo({
      '.gstack/ship-policy.json': policy,
      'docs/benchmarks/t.jsonl': '{"x":1}\n',
      'src/app.ts': 'export const a = 1;\n',
    });
    const head = r.commit({ 'docs/benchmarks/t.jsonl': null, 'src/app.ts': 'export const a = 2;\n' });

    const realGit = Bun.which('git')!;
    const shim = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-fail-shim-'));
    dirs.push(shim);
    fs.writeFileSync(path.join(shim, 'git'), `#!/bin/sh
for a in "$@"; do
  if [ "$a" = "-U0" ]; then
    echo "fatal: simulated diff -U0 failure" >&2
    exit 128
  fi
done
exec '${realGit}' "$@"
`, { mode: 0o755 });

    const savedPath = process.env.PATH;
    process.env.PATH = `${shim}${path.delimiter}${savedPath}`;
    try {
      const c = collectCommit(r.dir, r.baseSha, head);
      expect(c.errors.map(e => e.code)).toEqual(['numstat_failed']);
      expect(c.errors[0]!.detail).toContain('simulated diff -U0 failure');
      expect(c.paths).toEqual([]);

      const live = collectLive(r.dir, 'main');
      expect(live.errors.map(e => e.code)).toEqual(['numstat_failed']);
      expect(live.paths).toEqual([]);

      const cli = spawnSync(process.execPath, [...bunIsolationArgs(), path.join(BIN_DIR, 'gstack-review-plan'), '--base', 'main'], {
        cwd: r.dir, encoding: 'utf8', env: { ...r.env, PATH: process.env.PATH }, timeout: 60_000,
      });
      expect(cli.status).not.toBe(0);
      expect(cli.stderr).toContain('simulated diff -U0 failure');
    } finally {
      process.env.PATH = savedPath;
    }

    // Also prove hydrateRemoved fails closed when git diff -U0 fails during hydration.
    const deferred = collectCommit(r.dir, r.baseSha, head, { deferExcludedDeletes: true });
    expect(deferred.deferredRemoved).toEqual(['docs/benchmarks/t.jsonl']);
    process.env.PATH = `${shim}${path.delimiter}${savedPath}`;
    try {
      expect(hydrateRemoved(r.dir, [deferred.mergeBase!, head], deferred, undefined)).toBe(false);
      expect(deferred.errors.map(e => e.code)).toEqual(['numstat_failed']);
      expect(deferred.errors[0]!.detail).toContain('simulated diff -U0 failure');
    } finally {
      process.env.PATH = savedPath;
    }

    // Prove hydrateRemoved fails closed when a deferred path disappears from the working tree before hydration.
    const liveDef = collectLive(r.dir, 'main', { deferExcludedDeletes: true });
    expect(liveDef.deferredRemoved).toEqual(['docs/benchmarks/t.jsonl']);
    r.git('checkout', 'main', '--', 'docs/benchmarks/t.jsonl');
    expect(hydrateRemoved(r.dir, [liveDef.mergeBase!], liveDef, undefined)).toBe(false);
    expect(liveDef.errors.map(e => e.code)).toEqual(['numstat_failed']);
    expect(liveDef.errors[0]!.detail).toContain('deferred path missing during hydration');
  }, 60_000);

  // Value: protects=gstack-gate-diff --format summary omits hunk bodies on stdout while preserving GATE_SUMMARY,
  //   tagged path JSONL, and full hunk bodies in the artifact; fails_when=review-plan or ship-receipt pipes >64 MiB of
  //   test/snapshot hunk bodies over stdout; seam=bin/gstack-gate-diff --format summary
  test('gstack-gate-diff --format summary omits hunk bodies on stdout while keeping full bodies in the artifact', () => {
    const r = makeRepo({
      'test/sample.test.ts': "test('works', () => { expect(1).toBe(1); });\n",
    });
    const skippedCall = ['test', 'skip'].join('.') + "('works', () => { expect(1).toBe(1); });";
    r.commit({
      'test/sample.test.ts': skippedCall + '\n',
    }, 'skip test');
    const sum = spawnSync(process.execPath, [...bunIsolationArgs(), path.join(BIN_DIR, 'gstack-gate-diff'), 'main', '--format', 'summary'], {
      cwd: r.dir, encoding: 'utf8', env: r.env, timeout: 60_000,
    });
    expect(sum.status, sum.stderr).toBe(0);
    const lines = sum.stdout.trimEnd().split('\n');
    expect(lines[0]).toMatch(/^GATE_SUMMARY: .*tagged=\{RH-1:1\}/);
    expect(lines.length).toBe(2);
    const rec = JSON.parse(lines[1]!);
    expect(rec.path).toBe('test/sample.test.ts');
    expect(rec.tags).toEqual(['RH-1']);
    expect(rec.old).toBeUndefined();
    expect(rec.new).toBeUndefined();
    const artMatch = /artifact=(\S+)/.exec(lines[0]!);
    expect(artMatch).not.toBeNull();
    const artRec = JSON.parse(fs.readFileSync(artMatch![1]!, 'utf8').trim());
    expect(artRec.old).toContain("test('works', () => { expect(1).toBe(1); });");
    expect(artRec.new).toContain(skippedCall);
  }, 60_000);
});

describe('read-only diff reads never write inside the repository', () => {
  const tree = (root: string): string[] => {
    const out: string[] = [];
    const walk = (rel: string) => {
      for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
        const p = rel ? `${rel}/${e.name}` : e.name;
        out.push(e.isDirectory() ? `${p}/` : `${p} ${crypto.createHash('sha256').update(fs.readFileSync(path.join(root, p))).digest('hex')}`);
        if (e.isDirectory()) walk(p);
      }
    };
    walk('');
    return out.sort();
  };
  const scratch = (dir: string) => fs.readdirSync(dir).filter(f => f.startsWith('gstack-diff-'));

  // Value: protects=gstack-review-plan, gstack-gate-diff and the streaming diff readers keep their private scratch
  //   files in TMPDIR and leave .git/ and the working tree exactly as they found them; fails_when=a streamed diff
  //   writes its temp directory under .git/ (the #5038 .git/gstack-diff regression the exploratory ship evals caught)
  //   or changes any .git/ file's bytes, or leaves a gstack-diff-* directory behind; seam=gitDiffLines, gitDiffInParts, gitDiffPatchId, collectLive,
  //   bin/gstack-review-plan and bin/gstack-gate-diff on a fixture repo with a private TMPDIR and the private object
  //   store the exploratory ship fixture gives (test/helpers/qa-callers-fixture.ts), so git's own blob writes stay out
  test('.git/ and the working tree are byte-for-byte untouched and TMPDIR holds no leftovers', () => {
    const r = makeRepo({ 'src/app.ts': 'export const x = 1;\n', 'docs/old.md': 'old\n' });
    r.commit({ 'src/app.ts': 'export const x = 2;\n', 'docs/old.md': null, 'src/new.ts': 'export const y = 1;\n' });
    r.write({ 'src/app.ts': 'export const x = 3;\n', 'src/untracked.ts': 'export const z = 1;\n' });
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rc-large-tmpdir-')));
    dirs.push(tmp);
    const objects = path.join(tmp, 'git-objects');
    fs.cpSync(path.join(r.dir, '.git', 'objects'), objects, { recursive: true });
    const scoped = { TMPDIR: tmp, TMP: tmp, TEMP: tmp, GIT_OPTIONAL_LOCKS: '0', GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: '' };
    const env = { ...r.env, ...scoped };
    r.git('status', '--porcelain');
    const gitBefore = tree(path.join(r.dir, '.git'));
    const workBefore = r.git('status', '--porcelain', '--ignored', '--untracked-files=all');

    const saved = Object.fromEntries(Object.keys(scoped).map(k => [k, process.env[k]]));
    Object.assign(process.env, scoped);
    try {
      expect(fs.realpathSync(os.tmpdir())).toBe(tmp);
      const seen: string[] = [];
      const lines = gitDiffLines(['diff', '--no-color', 'main', '--'], { cwd: r.dir, timeout: 60_000, env }, () => {
        for (const d of scratch(tmp)) seen.push(`${d}:${(fs.statSync(path.join(tmp, d)).mode & 0o777).toString(8)}`);
      });
      expect(lines).toEqual({ ok: true });
      expect(seen.length).toBeGreaterThan(0);
      for (const s of seen) expect(s).toMatch(/^gstack-diff-[^:]+:700$/);
      expect(gitDiffInParts(['diff', '--no-color', 'main', '--'], { cwd: r.dir, timeout: 60_000, env }, () => {}, 64)).toEqual({ ok: true });
      expect(gitDiffPatchId(['diff', '--no-color', 'main', 'HEAD'], { cwd: r.dir, timeout: 60_000, env }).ok).toBe(true);
      expect(gitDiffLines(['diff', 'f'.repeat(40), '--'], { cwd: r.dir, timeout: 60_000, env }, () => {}).ok).toBe(false);
      expect(collectLive(r.dir, 'main').errors).toEqual([]);
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }

    const plan = spawnSync(process.execPath, [...bunIsolationArgs(), path.join(BIN_DIR, 'gstack-review-plan'), '--base', 'main', '--json'], {
      cwd: r.dir, encoding: 'utf8', env, timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
    });
    expect(plan.status, plan.stderr).toBe(0);
    const gate = spawnSync(process.execPath, [...bunIsolationArgs(), path.join(BIN_DIR, 'gstack-gate-diff'), 'main', '--format', 'summary'], {
      cwd: r.dir, encoding: 'utf8', env, timeout: 60_000,
    });
    expect(gate.status, gate.stderr).toBe(0);

    expect(tree(path.join(r.dir, '.git'))).toEqual(gitBefore);
    expect(fs.existsSync(path.join(r.dir, '.git', 'gstack-diff'))).toBe(false);
    expect(r.git('status', '--porcelain', '--ignored', '--untracked-files=all')).toBe(workBefore);
    expect(scratch(tmp)).toEqual([]);
    expect(fs.readdirSync(tmp).sort()).toEqual(['git-objects']);
  }, 60_000);
});
