/**
 * review_exclude_paths with review_built (docs/ship-policy.md#review-built):
 * a base-declared deterministic build output verified byte-for-byte leaves the
 * review diff (bypassing only SOURCE and named-by-code for its own path) while
 * inputs, manifest, secrets, gate tags, and offline receipt binding all stay intact.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { builtCacheRoot, warmBuiltCacheForPin } from '../lib/review-built';
import { disclosureLine, reviewExclude } from '../lib/review-exclude';
import { collectCommit } from '../lib/review-collect';
import { excludeMismatch, receiptReviewAtHead } from '../lib/ship-receipt-depth';
import { REVIEW_BUILT_KEY_VERSION } from '../lib/ship-policy';
import { cleanup, commit, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/pregate-fixture';

setDefaultTimeout(120_000);
const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

const BIN = path.join(import.meta.dir, '..', 'bin');
const KEY = ['OPENAI_API_KEY=sk', 'proj', 'Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zAb7cDe0fGh3iJk6lMn9o'].join('-');
const BUILD_SCRIPT = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const src = fs.readFileSync(path.join('src', 'app.js'), 'utf8');",
  "const html = '<!doctype html><html><body><script>' + src.trim() + '</script></body></html>\\n';",
  "fs.mkdirSync('dist', { recursive: true });",
  "fs.writeFileSync(path.join('dist', 'bundle.html'), html);",
].join('\n') + '\n';

const renderHtml = (src: string) => `<!doctype html><html><body><script>${src.trim()}</script></body></html>\n`;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

const TARGET = {
  artifact: 'lib/bundle/dist/bundle.html',
  cwd: 'lib/bundle',
  command: 'node scripts/build.js',
  inputs: ['lib/bundle/src', 'lib/bundle/scripts/build.js'],
  manifest: 'lib/bundle/dist/BUILD_INFO.json',
};

function makePolicy(opts: { exclude?: string[]; built?: boolean } = {}) {
  return JSON.stringify({
    review_exclude_paths: opts.exclude ?? ['lib/bundle/dist/bundle.html'],
    ...(opts.built === false ? {} : { review_built: { targets: [TARGET] } }),
    min_gstack_version: REVIEW_BUILT_KEY_VERSION,
  }, null, 2) + '\n';
}

function makeFixture(opts: { exclude?: string[]; built?: boolean; src?: string } = {}) {
  const src = opts.src ?? 'window.VERSION = "1.0.0";\n';
  const html = renderHtml(src);
  const repo = makeFixtureRepo({
    prefix: 'gstack-bx-',
    baseFiles: {
      '.gstack/ship-policy.json': makePolicy(opts),
      'src/loader.ts': 'export const BUNDLE = "lib/bundle/dist/bundle.html";\n',
      'lib/bundle/src/app.js': src,
      'lib/bundle/scripts/build.js': BUILD_SCRIPT,
      'lib/bundle/dist/bundle.html': html,
      'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(html) }) + '\n',
    },
  });
  repos.push(repo);
  repo.git('checkout', '-q', '-b', 'feat');
  const plan = (args: string[] = []) => runBin(repo, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', ...args]);
  return { repo, plan };
}

describe('review_exclude_paths with review_built', () => {
  test('verified built .html artifact is excluded despite SOURCE and named-by-code, and offline receipt binds the exact digest', () => {
    const f = makeFixture();
    const nextSrc = 'window.VERSION = "2.0.0";\n';
    const nextHtml = renderHtml(nextSrc);
    const head = commit(f.repo, {
      'lib/bundle/src/app.js': nextSrc,
      'lib/bundle/dist/bundle.html': nextHtml,
      'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(nextHtml) }) + '\n',
    }, 'bump bundle');

    // Without --allow-repo-commands and cold cache: never executes build, keeps artifact as code.
    const coldJson = f.plan(['--json']);
    expect(coldJson.status, coldJson.err).toBe(EXIT.ok);
    const cold = JSON.parse(coldJson.out).review_exclude;
    expect(cold.excluded).toBe(0);
    expect(cold.kept_files).toEqual([{ path: 'lib/bundle/dist/bundle.html', reason: 'code' }]);
    expect(cold.built_selection.failed[0].verdict).toBe('not-cached');

    // With --allow-repo-commands: builds in staging, caches, and excludes artifact while keeping inputs + manifest.
    const warmText = f.plan(['--allow-repo-commands']);
    expect(warmText.status, warmText.err).toBe(EXIT.ok);
    expect(warmText.out).toMatch(/REVIEW_EXCLUDE: patterns=1\/1 excluded=1 .*content=built:1/);
    expect(warmText.out).toContain('REVIEW_BUILT: verified=1 unverified=0 targets=1');
    expect(warmText.out).toContain('REVIEW_BUILT_TARGET: lib/bundle/dist/bundle.html');

    // Subsequent gstack-review-plan WITHOUT --allow-repo-commands uses cache and matches exact digest.
    const warmJson = f.plan(['--json']);
    expect(warmJson.status, warmJson.err).toBe(EXIT.ok);
    const active = JSON.parse(warmJson.out).review_exclude;
    expect(active.excluded).toBe(1);
    expect(active.content.built).toBe(1);
    expect(active.built_selection.verified).toEqual(['lib/bundle/dist/bundle.html']);
    expect(disclosureLine(active)).toContain('1 of the excluded files are deterministic build outputs');

    // Offline receipt recomputation (never runs build commands) binds the exact same digest.
    const prevState = process.env.GSTACK_STATE_ROOT;
    process.env.GSTACK_STATE_ROOT = f.repo.env.GSTACK_STATE_ROOT;
    try {
      const rec = receiptReviewAtHead(f.repo.work, 'main', BIN, head);
      expect(rec.exclude.state).toBe('active');
      if (rec.exclude.state !== 'active') return;
      expect(rec.exclude.record.digest).toBe(active.digest);
      expect(rec.exclude.excluded.has('lib/bundle/dist/bundle.html')).toBe(true);
    } finally {
      if (prevState === undefined) delete process.env.GSTACK_STATE_ROOT;
      else process.env.GSTACK_STATE_ROOT = prevState;
    }
  });

  test('tampered 1-byte artifact stays kept as code and names REVIEW_BUILT_KEPT', () => {
    const f = makeFixture();
    const nextSrc = 'window.VERSION = "2.1.0";\n';
    const badHtml = renderHtml(nextSrc) + '<!-- tampered -->\n';
    commit(f.repo, {
      'lib/bundle/src/app.js': nextSrc,
      'lib/bundle/dist/bundle.html': badHtml,
      'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(badHtml) }) + '\n',
    }, 'tamper');

    const text = f.plan(['--allow-repo-commands']);
    expect(text.status, text.err).toBe(EXIT.ok);
    expect(text.out).toContain('REVIEW_BUILT_KEPT: mismatched lib/bundle/dist/bundle.html');
    const j = JSON.parse(f.plan(['--json']).out).review_exclude;
    expect(j.excluded).toBe(0);
    expect(j.kept_files).toEqual([{ path: 'lib/bundle/dist/bundle.html', reason: 'code' }]);
  });

  test('secret value line inside a verified built artifact is STILL kept as secret-line', () => {
    const f = makeFixture();
    const secretSrc = `window.SECRET = "${KEY}";\n`;
    const secretHtml = renderHtml(secretSrc);
    commit(f.repo, {
      'lib/bundle/src/app.js': secretSrc,
      'lib/bundle/dist/bundle.html': secretHtml,
      'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(secretHtml) }) + '\n',
    }, 'embed secret');

    const j = JSON.parse(f.plan(['--allow-repo-commands', '--json']).out).review_exclude;
    expect(j.excluded).toBe(0);
    expect(j.kept_files).toEqual([{ path: 'lib/bundle/dist/bundle.html', reason: 'secret-line' }]);
  });

  test('review_exclude_paths matching an input or manifest refuses review_built and keeps the artifact', () => {
    const f = makeFixture({ exclude: ['lib/bundle/**'] });
    const nextSrc = 'window.VERSION = "2.2.0";\n';
    const nextHtml = renderHtml(nextSrc);
    commit(f.repo, {
      'lib/bundle/src/app.js': nextSrc,
      'lib/bundle/dist/bundle.html': nextHtml,
      'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(nextHtml) }) + '\n',
    }, 'broad exclude');

    const text = f.plan(['--allow-repo-commands']);
    expect(text.status, text.err).toBe(EXIT.ok);
    expect(text.out).toContain('REVIEW_BUILT: unavailable');
    expect(text.out).toContain('matches review_exclude_paths');
    const j = JSON.parse(f.plan(['--json']).out).review_exclude;
    expect(j.content.built).toBe(0);
    expect(j.kept_files.some((k: { path: string; reason: string }) => k.path === 'lib/bundle/dist/bundle.html' && k.reason === 'code')).toBe(true);
  });

  test('uncommitted working-tree edit to artifact or input keeps artifact in review', () => {
    const f = makeFixture();
    const nextSrc = 'window.VERSION = "2.3.0";\n';
    const nextHtml = renderHtml(nextSrc);
    commit(f.repo, {
      'lib/bundle/src/app.js': nextSrc,
      'lib/bundle/dist/bundle.html': nextHtml,
      'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(nextHtml) }) + '\n',
    }, 'clean commit');

    expect(JSON.parse(f.plan(['--allow-repo-commands', '--json']).out).review_exclude.excluded).toBe(1);

    // Dirty the committed artifact on disk without committing.
    fs.writeFileSync(path.join(f.repo.work, 'lib/bundle/dist/bundle.html'), nextHtml + '<!-- dirty -->\n');
    const dirty = JSON.parse(f.plan(['--json']).out).review_exclude;
    expect(dirty.excluded).toBe(0);
    expect(dirty.built_selection.failed[0].detail).toContain('changed in the working tree');
  });

  test('deleting a verified built artifact excludes the deletion by verifying mergeBase; deleting a tampered base keeps it', () => {
    const f = makeFixture();
    f.repo.git('rm', '-q', 'lib/bundle/dist/bundle.html');
    f.repo.git('commit', '-q', '-m', 'delete verified bundle');

    const delOk = JSON.parse(f.plan(['--allow-repo-commands', '--json']).out).review_exclude;
    expect(delOk.excluded).toBe(1);
    expect(delOk.content.built).toBe(1);

    // Tampered artifact on base: deleting it must stay in review.
    const fBad = makeFixture();
    const badBase = makeFixtureRepo({
      prefix: 'gstack-bx-delbad-',
      baseFiles: {
        '.gstack/ship-policy.json': makePolicy(),
        'lib/bundle/src/app.js': 'window.VERSION = "1.0.0";\n',
        'lib/bundle/scripts/build.js': BUILD_SCRIPT,
        'lib/bundle/dist/bundle.html': '<!doctype html><html><body>hand-written</body></html>\n',
        'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: 'deadbeef' }) + '\n',
      },
    });
    repos.push(badBase);
    badBase.git('checkout', '-q', '-b', 'feat');
    badBase.git('rm', '-q', 'lib/bundle/dist/bundle.html');
    badBase.git('commit', '-q', '-m', 'delete tampered base bundle');
    const delBad = JSON.parse(runBin(badBase, 'gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--allow-repo-commands', '--json']).out).review_exclude;
    expect(delBad.excluded).toBe(0);
    expect(delBad.kept_files).toEqual([{ path: 'lib/bundle/dist/bundle.html', reason: 'code' }]);
    void fBad;
  });

  test('gate-tagged verified built artifact stays kept as gate-tagged', () => {
    // Place output outside dist/ so gstack-gate-diff scans its hunks and tags test.skip.
    const outScript = BUILD_SCRIPT.replace("'dist'", "'out'").replace("'dist'", "'out'");
    const outTarget = {
      artifact: 'lib/bundle/out/bundle.html',
      cwd: 'lib/bundle',
      command: 'node scripts/build.js',
      inputs: ['lib/bundle/src', 'lib/bundle/scripts/build.js'],
      manifest: 'lib/bundle/out/BUILD_INFO.json',
    };
    const initSrc = 'window.VERSION = "1.0.0";\n';
    const initHtml = renderHtml(initSrc);
    const repo = makeFixtureRepo({
      prefix: 'gstack-bx-gate-',
      baseFiles: {
        '.gstack/ship-policy.json': JSON.stringify({
          review_exclude_paths: ['lib/bundle/out/bundle.html'],
          review_built: { targets: [outTarget] },
          min_gstack_version: REVIEW_BUILT_KEY_VERSION,
        }, null, 2) + '\n',
        'lib/bundle/src/app.js': initSrc,
        'lib/bundle/scripts/build.js': outScript,
        'lib/bundle/out/bundle.html': initHtml,
        'lib/bundle/out/BUILD_INFO.json': JSON.stringify({ sha256: sha256(initHtml) }) + '\n',
      },
    });
    repos.push(repo);
    repo.git('checkout', '-q', '-b', 'feat');
    const gateSrc = 'test.skip("bypassed", () => {});\n';
    const gateHtml = renderHtml(gateSrc);
    commit(repo, {
      'lib/bundle/src/app.js': gateSrc,
      'lib/bundle/out/bundle.html': gateHtml,
      'lib/bundle/out/BUILD_INFO.json': JSON.stringify({ sha256: sha256(gateHtml) }) + '\n',
    }, 'embed gate-tagged skip');

    const r = runBin(repo, 'gstack-review-plan', ['--base', 'main', '--allow-repo-commands', '--json']);
    expect(r.status, r.err).toBe(EXIT.ok);
    const j = JSON.parse(r.out).review_exclude;
    expect(j.excluded).toBe(0);
    expect(j.kept_files).toEqual([{ path: 'lib/bundle/out/bundle.html', reason: 'gate-tagged' }]);
  });

  test('repo without review_built stays byte-identical and emits no REVIEW_BUILT lines', () => {
    const f = makeFixture({ built: false });
    commit(f.repo, { 'src/other.ts': 'export const y = 1;\n' }, 'unrelated change');
    const text = f.plan();
    expect(text.status, text.err).toBe(EXIT.ok);
    expect(text.out).not.toContain('REVIEW_BUILT');
  });

  test('cross-machine cold cache names BUILT_NOT_CACHED in excludeMismatch and warmBuiltCacheForPin restores parity', () => {
    const f = makeFixture();
    const nextSrc = 'window.VERSION = "8.0.0";\n';
    const nextHtml = renderHtml(nextSrc);
    commit(f.repo, {
      'lib/bundle/src/app.js': nextSrc,
      'lib/bundle/dist/bundle.html': nextHtml,
      'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(nextHtml) }) + '\n',
    }, 'machine A change');
    const pin = f.repo.git('rev-parse', 'HEAD');
    const baseSha = f.repo.git('rev-parse', 'main');

    // Machine A verifies and records digest.
    const planA = f.plan(['--allow-repo-commands', '--json']);
    expect(planA.status, planA.err).toBe(EXIT.ok);
    const recA = JSON.parse(planA.out).review_exclude;
    expect(recA.excluded).toBe(1);

    // Machine B has a completely cold state root: offline reviewExclude keeps the artifact and excludeMismatch names BUILT_NOT_CACHED.
    const coldRoot = path.join(f.repo.root, 'machine-b-state');
    const prevState = process.env.GSTACK_STATE_ROOT;
    process.env.GSTACK_STATE_ROOT = coldRoot;
    try {
      const c = collectCommit(f.repo.work, baseSha, pin, { deferExcludedDeletes: true });
      const coldX = reviewExclude({
        root: f.repo.work, baseSha, ref: 'main', mergeBase: c.mergeBase!, head: pin,
        perPath: c.perPath, added: c.added, removed: c.removed, executables: c.executables,
        classRoot: c.root ?? [], gateTagged: new Set(), context: 'gstack-ship-queue',
      });
      expect(coldX.state).toBe('active');
      const mismatch = excludeMismatch(coldX, { review_exclude: { digest: recA.digest, source: recA.source } } as never, pin, 'origin/main');
      expect(mismatch).toContain('BUILT_NOT_CACHED');
      expect(mismatch).toContain(`gstack-built-verify --base main --head ${pin} --allow-repo-commands`);

      // Machine B warms its cache (as land --allow-repo-commands does), then offline reviewExclude matches Machine A's digest.
      const policy = JSON.parse(fs.readFileSync(path.join(f.repo.work, '.gstack/ship-policy.json'), 'utf8'));
      const warmed = warmBuiltCacheForPin({
        root: f.repo.work, policy, mergeBase: c.mergeBase!, head: pin, cacheRoot: builtCacheRoot(coldRoot),
      });
      expect(warmed && !('error' in warmed) && warmed.verified).toEqual(['lib/bundle/dist/bundle.html']);
      const warmX = reviewExclude({
        root: f.repo.work, baseSha, ref: 'main', mergeBase: c.mergeBase!, head: pin,
        perPath: c.perPath, added: c.added, removed: c.removed, executables: c.executables,
        classRoot: c.root ?? [], gateTagged: new Set(), context: 'gstack-ship-queue',
      });
      expect(warmX.state).toBe('active');
      expect(excludeMismatch(warmX, { review_exclude: { digest: recA.digest, source: recA.source } } as never, pin, 'origin/main')).toBeNull();
    } finally {
      if (prevState === undefined) delete process.env.GSTACK_STATE_ROOT;
      else process.env.GSTACK_STATE_ROOT = prevState;
    }
  });
});
