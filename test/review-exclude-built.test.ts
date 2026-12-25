/**
 * review_exclude_paths with review_built (docs/ship-policy.md#review-built):
 * a base-declared deterministic build output verified byte-for-byte leaves the
 * review diff (bypassing only SOURCE and named-by-code for its own path) while
 * inputs, manifest, secrets, gate tags, and offline receipt binding all stay intact.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { builtCacheRoot, builtExcludeLines, builtPolicy, resolveBuilt, warmBuiltCacheForPin } from '../lib/review-built';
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

  test('deleting a review_built artifact always stays in review (never hidden by base rebuild)', () => {
    const f = makeFixture();
    f.repo.git('rm', '-q', 'lib/bundle/dist/bundle.html');
    f.repo.git('commit', '-q', '-m', 'delete bundle');

    const text = f.plan(['--allow-repo-commands']);
    expect(text.status, text.err).toBe(EXIT.ok);
    expect(text.out).toContain('REVIEW_BUILT_KEPT: absent-local lib/bundle/dist/bundle.html');
    const del = JSON.parse(f.plan(['--allow-repo-commands', '--json']).out).review_exclude;
    expect(del.excluded).toBe(0);
    expect(del.kept_files).toEqual([{ path: 'lib/bundle/dist/bundle.html', reason: 'code' }]);
  });

  test('non-SOURCE (.csv) failed built target and protected data inputs stay kept even under broad data globs', () => {
    const csvScript = [
      "const fs = require('node:fs');",
      "const raw = fs.readFileSync('in.csv', 'utf8');",
      "fs.writeFileSync('out.csv', 'id,val\n' + raw.trim() + '\n');",
    ].join('\n') + '\n';
    const repo = makeFixtureRepo({
      prefix: 'gstack-bx-csv-',
      baseFiles: {
        '.gstack/ship-policy.json': JSON.stringify({
          review_exclude_paths: ['data/**'],
          review_built: {
            targets: [{
              artifact: 'data/out.csv',
              cwd: 'data',
              command: 'node ../scripts/gen.js',
              inputs: ['data/in.csv', 'scripts/gen.js'],
            }],
          },
          min_gstack_version: REVIEW_BUILT_KEY_VERSION,
        }, null, 2) + '\n',
        'scripts/gen.js': csvScript,
        'data/in.csv': '1,a\n',
        'data/out.csv': 'id,val\n1,a\n',
      },
    });
    repos.push(repo);
    repo.git('checkout', '-q', '-b', 'feat');
    commit(repo, { 'data/in.csv': '2,b\n', 'data/out.csv': 'id,val\n999,tampered\n' }, 'tamper csv + edit input');

    // Both data/in.csv (protected input) and data/out.csv (tampered target) MUST stay kept as code, never dropped as data.
    const r = runBin(repo, 'gstack-review-plan', ['--base', 'main', '--allow-repo-commands', '--json']);
    expect(r.status, r.err).toBe(EXIT.ok);
    const j = JSON.parse(r.out).review_exclude;
    expect(j.excluded).toBe(0);
    expect(j.kept_files).toEqual([
      { path: 'data/in.csv', reason: 'code' },
      { path: 'data/out.csv', reason: 'code' },
    ]);

    // Separate repo where only out.csv matches review_exclude_paths (input is outside): tampered out.csv still stays kept as code!
    const repo2 = makeFixtureRepo({
      prefix: 'gstack-bx-csv2-',
      baseFiles: {
        '.gstack/ship-policy.json': JSON.stringify({
          review_exclude_paths: ['out/*.csv'],
          review_built: {
            targets: [{
              artifact: 'out/report.csv',
              cwd: '.',
              command: 'node scripts/gen.js',
              inputs: ['src/in.csv', 'scripts/gen.js'],
            }],
          },
          min_gstack_version: REVIEW_BUILT_KEY_VERSION,
        }, null, 2) + '\n',
        'scripts/gen.js': "const fs = require('node:fs'); fs.mkdirSync('out', { recursive: true }); fs.writeFileSync('out/report.csv', 'h\n' + fs.readFileSync('src/in.csv', 'utf8'));\n",
        'src/in.csv': '1,a\n',
        'out/report.csv': 'h\n1,a\n',
      },
    });
    repos.push(repo2);
    repo2.git('checkout', '-q', '-b', 'feat');
    commit(repo2, { 'src/in.csv': '2,b\n', 'out/report.csv': 'h\ntampered\n' }, 'tamper non-source csv output');
    const r2 = runBin(repo2, 'gstack-review-plan', ['--base', 'main', '--allow-repo-commands', '--json']);
    expect(r2.status, r2.err).toBe(EXIT.ok);
    const j2 = JSON.parse(r2.out).review_exclude;
    expect(j2.excluded).toBe(0);
    expect(j2.kept_files).toEqual([{ path: 'out/report.csv', reason: 'code' }]);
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

  test('gstack-ship-receipt write and excludeMismatch disclose verified-after-review hint when cache is warmed post-review', () => {
    const f = makeFixture();
    const nextSrc = 'window.VERSION = "9.0.0";\n';
    const nextHtml = renderHtml(nextSrc);
    const pin = commit(f.repo, {
      'lib/bundle/src/app.js': nextSrc,
      'lib/bundle/dist/bundle.html': nextHtml,
      'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(nextHtml) }) + '\n',
    }, 'bump bundle');

    // Review runs with cold cache (artifact stays kept in review) -> records keptPlan digest.
    const keptPlan = JSON.parse(f.plan(['--json']).out).review_exclude;
    expect(keptPlan.excluded).toBe(0);

    // Operator warms the cache AFTER review.
    const verified = runBin(f.repo, 'gstack-built-verify', ['--base', 'main', '--allow-repo-commands']);
    expect(verified.status, verified.out + verified.err).toBe(EXIT.ok);

    // excludeMismatch discloses verified-after-review hint.
    const prevState = process.env.GSTACK_STATE_ROOT;
    process.env.GSTACK_STATE_ROOT = f.repo.env.GSTACK_STATE_ROOT;
    try {
      const baseSha = f.repo.git('rev-parse', 'main');
      const c = collectCommit(f.repo.work, baseSha, pin, { deferExcludedDeletes: true });
      const warmX = reviewExclude({
        root: f.repo.work, baseSha, ref: 'main', mergeBase: c.mergeBase!, head: pin,
        perPath: c.perPath, added: c.added, removed: c.removed, executables: c.executables,
        classRoot: c.root ?? [], gateTagged: new Set(), context: 'gstack-ship-queue',
      });
      const msg = excludeMismatch(warmX, { review_exclude: { digest: keptPlan.digest, source: keptPlan.source } } as never, pin, 'origin/main');
      expect(msg).not.toBeNull();
      expect(msg).not.toContain('BUILT_NOT_CACHED');
      expect(msg).toContain("verified in this machine's cache [lib/bundle/dist/bundle.html]");
      expect(msg).toContain('warm the cache before gstack-review-plan/dispatch');
    } finally {
      if (prevState === undefined) delete process.env.GSTACK_STATE_ROOT;
      else process.env.GSTACK_STATE_ROOT = prevState;
    }

    // gstack-ship-receipt write also refuses with the verified-after-review hint when given the pre-warm digest.
    const bodyFile = path.join(f.repo.root, 'pr-body.md');
    fs.writeFileSync(bodyFile, 'Bump bundle\n');
    const writeRes = runBin(f.repo, 'gstack-ship-receipt', [
      'write', '--pr', '102', '--base', 'main', '--head', pin, '--body', bodyFile,
      '--review-exclude', keptPlan.digest, '--review-depth', 'full', '--gate-tagged', '0',
    ]);
    expect(writeRes.status).toBe(EXIT.fail);
    expect(writeRes.err).toContain('RECEIPT_INVALID');
    expect(writeRes.err).toContain("verified in this machine's cache [lib/bundle/dist/bundle.html]");
    expect(writeRes.err).toContain('if gstack-built-verify ran after the review');
  });

  test("gstack's diagram-render review_built declaration excludes only when cached and fails closed when uncached or tampered", () => {
    const livePolicy = JSON.parse(fs.readFileSync(path.join(import.meta.dir, '..', '.gstack', 'ship-policy.json'), 'utf8'));
    const liveTarget = builtPolicy(livePolicy)!.targets.find(t => t.artifact === 'lib/diagram-render/dist/diagram-render.html')!;
    expect(liveTarget).toBeDefined();

    const offlineTarget = { ...liveTarget, command: 'node scripts/build.js' };
    const offlineBuildScript = [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const src = fs.readFileSync(path.join('src', 'entry.ts'), 'utf8');",
      "const lock = fs.readFileSync('bun.lock', 'utf8');",
      "const pkg = fs.readFileSync('package.json', 'utf8');",
      "const html = '<!doctype html><html><body><script>' + src.trim() + lock.trim() + pkg.trim() + '</script></body></html>\\n';",
      "fs.mkdirSync('dist', { recursive: true });",
      "fs.writeFileSync(path.join('dist', 'diagram-render.html'), html);",
    ].join('\n') + '\n';
    const render = (src: string, lock: string, pkg: string) =>
      `<!doctype html><html><body><script>${src.trim()}${lock.trim()}${pkg.trim()}</script></body></html>\n`;

    const baseSrc = 'export const v = 1;\n';
    const baseLock = 'lock-v1\n';
    const basePkg = '{"name":"@gstack/diagram-render","overrides":{"dompurify":"3.4.17"}}\n';
    const baseHtml = render(baseSrc, baseLock, basePkg);
    const repo = makeFixtureRepo({
      prefix: 'gstack-diagram-built-',
      baseFiles: {
        '.gstack/ship-policy.json': JSON.stringify({
          review_exclude_paths: livePolicy.review_exclude_paths,
          review_built: { targets: [offlineTarget] },
          min_gstack_version: livePolicy.min_gstack_version,
        }, null, 2) + '\n',
        'lib/diagram-verify.ts': "export const BUNDLE = 'lib/diagram-render/dist/diagram-render.html';\n",
        'lib/diagram-render/package.json': basePkg,
        'lib/diagram-render/bun.lock': baseLock,
        'lib/diagram-render/src/entry.ts': baseSrc,
        'lib/diagram-render/scripts/build.js': offlineBuildScript,
        'lib/diagram-render/dist/diagram-render.html': baseHtml,
        'lib/diagram-render/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(baseHtml) }) + '\n',
      },
    });
    repos.push(repo);
    repo.git('checkout', '-q', '-b', 'feat');

    const nextPkg = '{"name":"@gstack/diagram-render","overrides":{"dompurify":"3.5.1"}}\n';
    const nextLock = 'lock-v2\n';
    const nextHtml = render(baseSrc, nextLock, nextPkg);
    commit(repo, {
      'lib/diagram-render/package.json': nextPkg,
      'lib/diagram-render/bun.lock': nextLock,
      'lib/diagram-render/dist/diagram-render.html': nextHtml,
      'lib/diagram-render/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(nextHtml) }) + '\n',
    }, 'bump dompurify');
    const baseSha = repo.git('rev-parse', 'main');
    const cleanHead = repo.git('rev-parse', 'HEAD');

    const runExclude = (stateRoot: string, rev: string) => {
      const prev = process.env.GSTACK_STATE_ROOT;
      process.env.GSTACK_STATE_ROOT = stateRoot;
      try {
        const c = collectCommit(repo.work, baseSha, rev, { deferExcludedDeletes: true });
        return reviewExclude({
          root: repo.work, baseSha, ref: 'main', mergeBase: c.mergeBase!, head: rev,
          perPath: c.perPath, added: c.added, removed: c.removed, executables: c.executables,
          classRoot: repo.work, gateTagged: new Set(), context: 'gstack-review-plan',
        });
      } finally {
        if (prev === undefined) delete process.env.GSTACK_STATE_ROOT;
        else process.env.GSTACK_STATE_ROOT = prev;
      }
    };

    const coldState = path.join(repo.root, 'state-cold');
    const cold = runExclude(coldState, cleanHead);
    expect(cold.state).toBe('active');
    if (cold.state === 'active') {
      expect([...cold.excluded]).toEqual([]);
      expect(cold.kept).toEqual([{ path: liveTarget.artifact, reason: 'code' }]);
      expect(builtExcludeLines(cold.built, 'main').join('\n')).toContain('REVIEW_BUILT_KEPT: not-cached lib/diagram-render/dist/diagram-render.html');
    }

    const warmState = path.join(repo.root, 'state-warm');
    const built = resolveBuilt({ root: repo.work, rev: cleanHead, targets: [offlineTarget], exec: true, cacheRoot: builtCacheRoot(warmState) });
    expect(built[0]!.verdict).toBe('verified');

    const warm = runExclude(warmState, cleanHead);
    expect(warm.state).toBe('active');
    if (warm.state === 'active') {
      expect([...warm.excluded]).toEqual([liveTarget.artifact]);
      expect(warm.kept).toEqual([]);
      expect(warm.content.built).toBe(1);
      expect(warm.excluded.has(liveTarget.manifest!)).toBe(false);
      expect(warm.excluded.has('lib/diagram-render/package.json')).toBe(false);
    }

    commit(repo, { 'lib/diagram-render/dist/diagram-render.html': nextHtml + ' ' }, 'tamper 1 byte');
    const tamperedHead = repo.git('rev-parse', 'HEAD');
    const bad = resolveBuilt({ root: repo.work, rev: tamperedHead, targets: [offlineTarget], exec: true, cacheRoot: builtCacheRoot(warmState) });
    expect(bad[0]!.verdict).toBe('mismatched');
    const tampered = runExclude(warmState, tamperedHead);
    expect(tampered.state).toBe('active');
    if (tampered.state === 'active') {
      expect([...tampered.excluded]).toEqual([]);
      expect(tampered.kept).toEqual([{ path: liveTarget.artifact, reason: 'code' }]);
    }
  });
});
