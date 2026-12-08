/**
 * review_built and gstack-built-verify (docs/ship-policy.md#review-built):
 * deterministic committed build artifacts verify byte-for-byte in isolated staging
 * from base-declared inputs, fail closed on tamper/symlink/mode/dirty/cache-miss,
 * strip secrets from the build child environment, and never run without --allow-repo-commands.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { EXIT } from '../lib/headless-artifacts';
import { builtCacheRoot, builtErrors, builtPolicy, resolveBuilt } from '../lib/review-built';
import { finish, REVIEW_BUILT_KEY_VERSION, validatePolicy } from '../lib/ship-policy';
import { cleanup, commit, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/pregate-fixture';

setDefaultTimeout(120_000);
const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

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

const DEFAULT_TARGET = {
  artifact: 'lib/bundle/dist/bundle.html',
  cwd: 'lib/bundle',
  command: 'node scripts/build.js',
  inputs: ['lib/bundle/src', 'lib/bundle/scripts/build.js'],
  manifest: 'lib/bundle/dist/BUILD_INFO.json',
};

function makeBuiltPolicy(targets: unknown[] = [DEFAULT_TARGET], exclude: string[] = ['lib/bundle/dist/bundle.html']) {
  return JSON.stringify({
    review_exclude_paths: exclude,
    review_built: { targets },
    min_gstack_version: REVIEW_BUILT_KEY_VERSION,
  }, null, 2) + '\n';
}

function makeBuiltRepo(opts: {
  targets?: unknown[];
  exclude?: string[];
  src?: string;
  script?: string;
  html?: string;
} = {}) {
  const src = opts.src ?? 'window.VERSION = "1.0.0";\n';
  const html = opts.html ?? renderHtml(src);
  const repo = makeFixtureRepo({
    prefix: 'gstack-built-',
    baseFiles: {
      '.gstack/ship-policy.json': makeBuiltPolicy(opts.targets, opts.exclude),
      'lib/bundle/src/app.js': src,
      'lib/bundle/scripts/build.js': opts.script ?? BUILD_SCRIPT,
      'lib/bundle/dist/bundle.html': html,
      'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(html) }) + '\n',
    },
  });
  repos.push(repo);
  repo.git('checkout', '-q', '-b', 'feat');
  return repo;
}

describe('review_built schema validation', () => {
  test('accepts a valid policy and enforces min_gstack_version floor', () => {
    const raw = {
      review_built: { targets: [DEFAULT_TARGET] },
      min_gstack_version: REVIEW_BUILT_KEY_VERSION,
    };
    expect(validatePolicy(raw)).toEqual([]);
    const normalized = builtPolicy(raw);
    expect(normalized?.targets[0]).toEqual({
      artifact: 'lib/bundle/dist/bundle.html',
      cwd: 'lib/bundle',
      command: 'node scripts/build.js',
      inputs: ['lib/bundle/scripts/build.js', 'lib/bundle/src'],
      manifest: 'lib/bundle/dist/BUILD_INFO.json',
      timeout_s: 120,
    });

    const missingFloor = finish(
      JSON.stringify({ review_built: { targets: [DEFAULT_TARGET] } }),
      { kind: 'head', label: 'x', ref: null, sha: null },
    );
    expect(missingFloor.errors.map(e => e.message).join('\n')).toContain(REVIEW_BUILT_KEY_VERSION);
  });

  test('rejects unsafe paths, globs, overlaps, duplicates, unknown keys, and bad bounds', () => {
    const check = (val: unknown) => {
      const errs: Array<{ code: string; path: string; message: string }> = [];
      builtErrors(val, errs, p => (p.startsWith('/') || p.split('/').includes('..') ? 'escapes repository' : null));
      return errs.map(e => `${e.path}:${e.message}`);
    };
    expect(check('bad')).toEqual(['review_built:must be { targets } or null']);
    expect(check({ targets: [], extra: 1 }).some(e => e.startsWith('review_built.extra:'))).toBe(true);
    expect(check({ targets: [{ ...DEFAULT_TARGET, artifact: 'lib/bundle/dist/*.html' }] }).join('\n')).toContain('glob');
    expect(check({ targets: [{ ...DEFAULT_TARGET, artifact: '../escape.html' }] }).join('\n')).toContain('escapes');
    expect(check({ targets: [{ ...DEFAULT_TARGET, artifact: '.gstack/out.html' }] }).join('\n')).toContain('.gstack/');
    expect(check({ targets: [{ ...DEFAULT_TARGET, artifact: '.github/out.html' }] }).join('\n')).toContain('.github/');
    expect(check({ targets: [{ ...DEFAULT_TARGET, inputs: ['lib/bundle/dist'] }] }).join('\n')).toContain('must not overlap artifact');
    expect(check({ targets: [{ ...DEFAULT_TARGET, inputs: ['lib/bundle/dist/bundle.html'] }] }).join('\n')).toContain('must not overlap artifact');
    expect(check({ targets: [{ ...DEFAULT_TARGET, manifest: 'lib/bundle/dist/bundle.html' }] }).join('\n')).toContain('must not overlap artifact');
    expect(check({ targets: [{ ...DEFAULT_TARGET, command: 'echo hi\necho bye' }] }).join('\n')).toContain('one-line');
    expect(check({ targets: [{ ...DEFAULT_TARGET, timeout_s: 5 }] }).join('\n')).toContain('between 10 and 600');
    expect(check({ targets: [{ ...DEFAULT_TARGET, timeout_s: 601 }] }).join('\n')).toContain('between 10 and 600');
    expect(check({ targets: [{ ...DEFAULT_TARGET, unknown: true }] }).join('\n')).toContain('unknown key');
    expect(check({ targets: [DEFAULT_TARGET, { ...DEFAULT_TARGET, artifact: 'LIB/bundle/dist/bundle.html' }] }).join('\n')).toContain('duplicate artifact');
  });
});

describe('gstack-built-verify', () => {
  test('refuses without --allow-repo-commands when uncached and executes nothing', () => {
    const marker = path.join(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'gstack-built-mark-')), 'ran');
    const repo = makeBuiltRepo({
      script: BUILD_SCRIPT + `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`,
    });
    const nextSrc = 'window.VERSION = "2.0.0";\n';
    const nextHtml = renderHtml(nextSrc);
    commit(repo, {
      'lib/bundle/src/app.js': nextSrc,
      'lib/bundle/dist/bundle.html': nextHtml,
      'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(nextHtml) }) + '\n',
    }, 'bump bundle');

    const refused = runBin(repo, 'gstack-built-verify', ['--base', 'main']);
    expect(refused.status).toBe(EXIT.refused);
    expect(refused.err).toContain('REPO_COMMANDS_NOT_ALLOWED');
    expect(refused.out).toContain('BUILT_COMMAND: lib/bundle/dist/bundle.html');
    expect(fs.existsSync(marker)).toBe(false);

    const offlineMiss = runBin(repo, 'gstack-built-verify', ['--base', 'main', '--offline']);
    expect(offlineMiss.status).toBe(EXIT.fail);
    expect(offlineMiss.out).toContain('BUILT_NOT_CACHED');
    expect(fs.existsSync(marker)).toBe(false);
    fs.rmSync(path.dirname(marker), { recursive: true, force: true });
  });

  test('verifies in isolated staging, caches verdict for --offline, and strips secret env vars', () => {
    const secretCheckScript = [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "if (process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY || process.env.GH_TOKEN) {",
      "  console.error('secret leaked into build child');",
      "  process.exit(42);",
      "}",
      "const src = fs.readFileSync(path.join('src', 'app.js'), 'utf8');",
      "const html = '<!doctype html><html><body><script>' + src.trim() + '</script></body></html>\\n';",
      "fs.mkdirSync('dist', { recursive: true });",
      "fs.writeFileSync(path.join('dist', 'bundle.html'), html);",
    ].join('\n') + '\n';

    const repo = makeBuiltRepo({ script: secretCheckScript });
    const nextSrc = 'window.VERSION = "2.1.0";\n';
    const nextHtml = renderHtml(nextSrc);
    commit(repo, {
      'lib/bundle/src/app.js': nextSrc,
      'lib/bundle/dist/bundle.html': nextHtml,
      'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(nextHtml) }) + '\n',
    }, 'bump bundle');

    const ok = runBin(repo, 'gstack-built-verify', ['--base', 'main', '--allow-repo-commands'], {
      OPENAI_API_KEY: ['sk', 'test', 'secret-should-be-stripped'].join('-'),
      ANTHROPIC_API_KEY: ['sk', 'ant', 'secret-should-be-stripped'].join('-'),
      GH_TOKEN: ['ghp', 'secret_should_be_stripped'].join('_'),
    });
    expect(ok.status, ok.out + ok.err).toBe(EXIT.ok);
    expect(ok.out).toContain('BUILT_TARGET: lib/bundle/dist/bundle.html verdict=verified');
    expect(ok.out).toContain('cached=no');
    expect(ok.out).toContain('BUILT_VERIFY: checked=1 verified=1 failed=0');

    // Offline and no-flag reruns answer purely from cache.
    const cached = runBin(repo, 'gstack-built-verify', ['--base', 'main', '--offline', '--json']);
    expect(cached.status, cached.out + cached.err).toBe(EXIT.ok);
    const parsed = JSON.parse(cached.out);
    expect(parsed.state).toBe('verified');
    expect(parsed.results[0].cached).toBe(true);

    // Corrupted cache entry fails closed offline.
    const cacheDir = path.join(builtCacheRoot(repo.env.GSTACK_STATE_ROOT), 'v1');
    const [cacheFile] = fs.readdirSync(cacheDir);
    fs.writeFileSync(path.join(cacheDir, cacheFile!), JSON.stringify({ corrupted: true }));
    const afterCorrupt = runBin(repo, 'gstack-built-verify', ['--base', 'main', '--offline']);
    expect(afterCorrupt.status).toBe(EXIT.fail);
    expect(afterCorrupt.out).toContain('BUILT_NOT_CACHED');
  });

  test('fails closed on 1-byte tampered artifact, missing output, build error, and dirty working tree', () => {
    const repo = makeBuiltRepo();
    const nextSrc = 'window.VERSION = "3.0.0";\n';
    const tampered = renderHtml(nextSrc) + '<!-- tampered -->\n';
    commit(repo, {
      'lib/bundle/src/app.js': nextSrc,
      'lib/bundle/dist/bundle.html': tampered,
      'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(tampered) }) + '\n',
    }, 'tamper bundle');

    const bad = runBin(repo, 'gstack-built-verify', ['--base', 'main', '--allow-repo-commands']);
    expect(bad.status).toBe(EXIT.fail);
    expect(bad.out).toContain('BUILT_MISMATCH');

    // Fix artifact, verify, then dirty an input in the working tree: must fail closed.
    const clean = renderHtml(nextSrc);
    commit(repo, {
      'lib/bundle/dist/bundle.html': clean,
      'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(clean) }) + '\n',
    }, 'fix bundle');
    expect(runBin(repo, 'gstack-built-verify', ['--base', 'main', '--allow-repo-commands']).status).toBe(EXIT.ok);

    fs.writeFileSync(path.join(repo.work, 'lib/bundle/src/app.js'), 'window.VERSION = "dirty";\n');
    const dirtyRes = runBin(repo, 'gstack-built-verify', ['--base', 'main', '--offline']);
    expect(dirtyRes.status).toBe(EXIT.fail);
    expect(dirtyRes.out).toContain('BUILT_MISMATCH');
    expect(dirtyRes.out).toContain('changed in the working tree');
  });

  test.skipIf(process.platform === 'win32')('rejects symlink-escape build script spoofing and non-100644 artifact/input modes', () => {
    const repo = makeBuiltRepo();
    const realArtifact = path.join(repo.work, 'lib/bundle/dist/bundle.html');
    // Malicious build script tries to symlink staged output to the tampered repo artifact.
    const symlinkSpoofScript = [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "fs.mkdirSync('dist', { recursive: true });",
      `fs.symlinkSync(${JSON.stringify(realArtifact)}, path.join('dist', 'bundle.html'));`,
    ].join('\n') + '\n';
    commit(repo, {
      'lib/bundle/scripts/build.js': symlinkSpoofScript,
      'lib/bundle/dist/bundle.html': '<!doctype html><html><body>tampered</body></html>\n',
    }, 'attempt symlink spoof');

    const spoof = runBin(repo, 'gstack-built-verify', ['--base', 'main', '--allow-repo-commands']);
    expect(spoof.status).toBe(EXIT.fail);
    expect(spoof.out).toContain('BUILT_MODE');
    expect(spoof.out).toContain('symlink');

    // Symlink committed inside declared inputs fails closed with BUILT_MODE.
    const repoLink = makeBuiltRepo();
    fs.symlinkSync('app.js', path.join(repoLink.work, 'lib/bundle/src/link.js'));
    const nextHtml = renderHtml('window.VERSION = "9.0.0";\n');
    fs.writeFileSync(path.join(repoLink.work, 'lib/bundle/dist/bundle.html'), nextHtml);
    repoLink.git('add', 'lib/bundle/src/link.js', 'lib/bundle/dist/bundle.html');
    repoLink.git('commit', '-q', '-m', 'add symlink input');
    const linkRes = runBin(repoLink, 'gstack-built-verify', ['--base', 'main', '--allow-repo-commands']);
    expect(linkRes.status).toBe(EXIT.fail);
    expect(linkRes.out).toContain('BUILT_MODE');
  });

  test('ignores head-only review_built additions (base branch only)', () => {
    const repo = makeFixtureRepo({
      prefix: 'gstack-built-head-',
      baseFiles: {
        '.gstack/ship-policy.json': JSON.stringify({ review_exclude_paths: ['lib/bundle/dist/bundle.html'], min_gstack_version: REVIEW_BUILT_KEY_VERSION }) + '\n',
        'lib/bundle/src/app.js': 'window.X = 1;\n',
        'lib/bundle/scripts/build.js': BUILD_SCRIPT,
        'lib/bundle/dist/bundle.html': renderHtml('window.X = 1;\n'),
      },
    });
    repos.push(repo);
    repo.git('checkout', '-q', '-b', 'feat');
    commit(repo, {
      '.gstack/ship-policy.json': makeBuiltPolicy(),
      'lib/bundle/src/app.js': 'window.X = 2;\n',
      'lib/bundle/dist/bundle.html': renderHtml('window.X = 2;\n'),
    }, 'try to self-declare review_built');

    const res = runBin(repo, 'gstack-built-verify', ['--base', 'main', '--allow-repo-commands']);
    expect(res.status).toBe(EXIT.ok);
    expect(res.out).toContain('BUILT_VERIFY: none');
  });

  test('rejects executable artifact (100755) and build command exiting non-zero or writing nothing', () => {
    const repo = makeBuiltRepo();
    const nextSrc = 'window.VERSION = "4.0.0";\n';
    const nextHtml = renderHtml(nextSrc);
    commit(repo, {
      'lib/bundle/src/app.js': nextSrc,
      'lib/bundle/dist/bundle.html': nextHtml,
      'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(nextHtml) }) + '\n',
    }, 'update');
    if (process.platform !== 'win32') fs.chmodSync(path.join(repo.work, 'lib/bundle/dist/bundle.html'), 0o755);
    repo.git('update-index', '--chmod=+x', 'lib/bundle/dist/bundle.html');
    repo.git('commit', '-q', '-m', 'make artifact executable');

    const execMode = runBin(repo, 'gstack-built-verify', ['--base', 'main', '--allow-repo-commands']);
    expect(execMode.status).toBe(EXIT.fail);
    expect(execMode.out).toContain('BUILT_MODE');

    // Non-zero exit and absent rebuilt output.
    const repoFail = makeBuiltRepo({ script: 'process.exit(1);\n' });
    commit(repoFail, { 'lib/bundle/dist/bundle.html': renderHtml('window.FAIL = 1;\n') }, 'trigger build fail');
    const failed = runBin(repoFail, 'gstack-built-verify', ['--base', 'main', '--allow-repo-commands']);
    expect(failed.status).toBe(EXIT.fail);
    expect(failed.out).toContain('BUILT_FAILED');

    const repoEmpty = makeBuiltRepo({ script: '// writes nothing\n' });
    commit(repoEmpty, { 'lib/bundle/dist/bundle.html': renderHtml('window.EMPTY = 1;\n') }, 'trigger absent rebuilt');
    const absent = runBin(repoEmpty, 'gstack-built-verify', ['--base', 'main', '--allow-repo-commands']);
    expect(absent.status).toBe(EXIT.fail);
    expect(absent.out).toContain('BUILT_ABSENT_REBUILT');
  });

  test('build child runs with a throwaway HOME and cannot see host HOME credentials or verdict cache', () => {
    const sentinelScript = [
      "const _fs = require('node:fs');",
      "const _path = require('node:path');",
      "if (_fs.existsSync(_path.join(process.env.HOME || '', '.host-sentinel'))) process.exit(42);",
      "if (_fs.existsSync(_path.join(process.env.HOME || '', '.gstack', 'built-cache'))) process.exit(43);",
      BUILD_SCRIPT,
    ].join('\n');
    const repo = makeBuiltRepo({ script: sentinelScript });
    const fakeHostHome = path.join(repo.root, 'host-home');
    fs.mkdirSync(path.join(fakeHostHome, '.gstack', 'built-cache'), { recursive: true });
    fs.writeFileSync(path.join(fakeHostHome, '.host-sentinel'), 'secret-token\n');
    const nextSrc = 'window.VERSION = "5.0.0";\n';
    const nextHtml = renderHtml(nextSrc);
    commit(repo, {
      'lib/bundle/src/app.js': nextSrc,
      'lib/bundle/dist/bundle.html': nextHtml,
      'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(nextHtml) }) + '\n',
    }, 'verify throwaway home');

    const res = runBin(repo, 'gstack-built-verify', ['--base', 'main', '--allow-repo-commands'], { HOME: fakeHostHome });
    expect(res.status, res.out + res.err).toBe(EXIT.ok);
    expect(res.out).toContain('verdict=verified');
  });

  test.skipIf(process.platform === 'win32')('timed-out build kills its entire process group and returns build-failed without throwing', () => {
    const repo = makeBuiltRepo();
    const leakFile = path.join(repo.root, 'leaked-grandchild.txt');
    const nextSrc = 'window.VERSION = "6.0.0";\n';
    const nextHtml = renderHtml(nextSrc);
    commit(repo, {
      'lib/bundle/src/app.js': nextSrc,
      'lib/bundle/dist/bundle.html': nextHtml,
      'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(nextHtml) }) + '\n',
    }, 'prepare timeout target');

    const res = resolveBuilt({
      root: repo.work,
      rev: 'HEAD',
      targets: [{
        artifact: 'lib/bundle/dist/bundle.html',
        cwd: 'lib/bundle',
        command: `sh -c 'sleep 2; echo survived > ${JSON.stringify(leakFile)}' & sleep 15`,
        inputs: ['lib/bundle/src', 'lib/bundle/scripts/build.js'],
        manifest: 'lib/bundle/dist/BUILD_INFO.json',
        timeout_s: 1,
      }],
      exec: true,
      cacheRoot: builtCacheRoot(path.join(repo.root, 'state')),
    });
    expect(res).toHaveLength(1);
    expect(res[0]!.verdict).toBe('build-failed');
    expect(res[0]!.detail).toContain('timed out');
    // Wait past the grandchild sleep to prove process-group SIGKILL terminated it.
    Bun.sleepSync(2300);
    expect(fs.existsSync(leakFile)).toBe(false);
  });

  test('--head <rev> verifies a committed revision without checking it out', () => {
    const repo = makeBuiltRepo();
    const nextSrc = 'window.VERSION = "7.0.0";\n';
    const nextHtml = renderHtml(nextSrc);
    commit(repo, {
      'lib/bundle/src/app.js': nextSrc,
      'lib/bundle/dist/bundle.html': nextHtml,
      'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(nextHtml) }) + '\n',
    }, 'commit on feat');
    const pin = repo.git('rev-parse', 'HEAD');
    // Switch back to main and dirty the working tree: --head verifies the pin purely from git objects.
    repo.git('checkout', '-q', 'main');
    fs.writeFileSync(path.join(repo.work, 'lib/bundle/dist/bundle.html'), 'dirty local worktree\n');

    const res = runBin(repo, 'gstack-built-verify', ['--base', 'main', '--head', pin, '--allow-repo-commands', '--json']);
    expect(res.status, res.out + res.err).toBe(EXIT.ok);
    const parsed = JSON.parse(res.out);
    expect(parsed.state).toBe('verified');
    expect(parsed.verified).toBe(1);
  });

  test('detects and cleans up a build command that tampers with the verdict cache, and binds manifest SHA in cache key', () => {
    const repo = makeBuiltRepo();
    const cacheDir = path.join(builtCacheRoot(path.join(repo.root, 'tamper-state')), 'v1');
    const forgedFile = path.join(cacheDir, 'forged.json');
    const tamperScript = [
      "const _fs = require('node:fs');",
      "const _path = require('node:path');",
      `_fs.mkdirSync(${JSON.stringify(cacheDir)}, { recursive: true });`,
      `_fs.writeFileSync(${JSON.stringify(forgedFile)}, '{"verdict":"verified"}');`,
      BUILD_SCRIPT,
    ].join('\n');
    const nextSrc = 'window.VERSION = "8.0.0";\n';
    const nextHtml = renderHtml(nextSrc);
    commit(repo, {
      'lib/bundle/scripts/build.js': tamperScript,
      'lib/bundle/src/app.js': nextSrc,
      'lib/bundle/dist/bundle.html': nextHtml,
      'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(nextHtml) }) + '\n',
    }, 'tamper verdict cache');

    const tamperRes = resolveBuilt({
      root: repo.work,
      rev: 'HEAD',
      targets: [{
        artifact: 'lib/bundle/dist/bundle.html',
        cwd: 'lib/bundle',
        command: 'node scripts/build.js',
        inputs: ['lib/bundle/src', 'lib/bundle/scripts/build.js'],
        manifest: 'lib/bundle/dist/BUILD_INFO.json',
        timeout_s: 30,
      }],
      exec: true,
      cacheRoot: builtCacheRoot(path.join(repo.root, 'tamper-state')),
    });
    expect(tamperRes[0]!.verdict).toBe('build-failed');
    expect(tamperRes[0]!.detail).toContain('verdict cache');
    expect(fs.existsSync(forgedFile)).toBe(false);

    // Manifest edit invalidates cache key instead of returning a stale hit.
    const repoMan = makeBuiltRepo();
    const s1 = 'window.VERSION = "9.0.0";\n';
    const h1 = renderHtml(s1);
    commit(repoMan, {
      'lib/bundle/src/app.js': s1,
      'lib/bundle/dist/bundle.html': h1,
      'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(h1), rev: 1 }) + '\n',
    }, 'initial manifest');
    expect(runBin(repoMan, 'gstack-built-verify', ['--base', 'main', '--allow-repo-commands']).status).toBe(EXIT.ok);
    expect(runBin(repoMan, 'gstack-built-verify', ['--base', 'main', '--offline']).status).toBe(EXIT.ok);
    commit(repoMan, {
      'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(h1), rev: 2 }) + '\n',
    }, 'change manifest only');
    const afterMan = runBin(repoMan, 'gstack-built-verify', ['--base', 'main', '--offline']);
    expect(afterMan.status).toBe(EXIT.fail);
    expect(afterMan.out).toContain('BUILT_NOT_CACHED');
  });

  test('concurrent gstack-built-verify runs sharing a cache serialize cleanly without clobbering entries', async () => {
    const binPath = path.resolve(import.meta.dir, '..', 'bin', 'gstack-built-verify');
    const sharedStateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-built-conc-state-'));
    const eventsLog = path.join(sharedStateRoot, 'events.log');
    const countLog = path.join(sharedStateRoot, 'same-target.log');

    const spawnVerify = (repo: FixtureRepo, args: string[]) => {
      const proc = Bun.spawn([process.execPath, ...bunIsolationArgs(), binPath, ...args], {
        cwd: repo.work,
        env: { ...process.env, ...repo.env, GSTACK_STATE_ROOT: sharedStateRoot },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      return Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]).then(([status, out, err]) => ({ status, out, err }));
    };

    try {
      const slowScript = (label: string, logFile: string) => [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        `fs.appendFileSync(${JSON.stringify(logFile)}, ${JSON.stringify(label + ':start\n')});`,
        'const until = Date.now() + 250; while (Date.now() < until) {}',
        "const src = fs.readFileSync(path.join('src', 'app.js'), 'utf8');",
        "const html = '<!doctype html><html><body><script>' + src.trim() + '</script></body></html>\\n';",
        "fs.mkdirSync('dist', { recursive: true });",
        "fs.writeFileSync(path.join('dist', 'bundle.html'), html);",
        `fs.appendFileSync(${JSON.stringify(logFile)}, ${JSON.stringify(label + ':end\n')});`,
      ].join('\n') + '\n';

      const repoA = makeBuiltRepo({ script: slowScript('A', eventsLog) });
      const srcA = 'window.VERSION = "conc-A";\n';
      const htmlA = renderHtml(srcA);
      commit(repoA, {
        'lib/bundle/src/app.js': srcA,
        'lib/bundle/dist/bundle.html': htmlA,
        'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(htmlA) }) + '\n',
      }, 'commit A');

      const repoB = makeBuiltRepo({ script: slowScript('B', eventsLog) });
      const srcB = 'window.VERSION = "conc-B";\n';
      const htmlB = renderHtml(srcB);
      commit(repoB, {
        'lib/bundle/src/app.js': srcB,
        'lib/bundle/dist/bundle.html': htmlB,
        'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(htmlB) }) + '\n',
      }, 'commit B');

      // Run two independent verifiers concurrently against the same shared cache root.
      const [resA, resB] = await Promise.all([
        spawnVerify(repoA, ['--base', 'main', '--allow-repo-commands', '--json']),
        spawnVerify(repoB, ['--base', 'main', '--allow-repo-commands', '--json']),
      ]);
      expect(resA.status, resA.out + resA.err).toBe(EXIT.ok);
      expect(resB.status, resB.out + resB.err).toBe(EXIT.ok);
      expect(JSON.parse(resA.out).state).toBe('verified');
      expect(JSON.parse(resB.out).state).toBe('verified');

      // Execution must have been strictly serialized (start/end pairs never interleaved).
      const events = fs.readFileSync(eventsLog, 'utf8').trim().split('\n');
      expect(events).toHaveLength(4);
      expect(events[0]!.split(':')[0]).toBe(events[1]!.split(':')[0]);
      expect(events[2]!.split(':')[0]).toBe(events[3]!.split(':')[0]);

      // Neither verifier deleted the other's cache file: both pass --offline cleanly.
      const v1Files = fs.readdirSync(path.join(builtCacheRoot(sharedStateRoot), 'v1')).filter(f => f.endsWith('.json'));
      expect(v1Files).toHaveLength(2);
      const [offA, offB] = await Promise.all([
        spawnVerify(repoA, ['--base', 'main', '--offline', '--json']),
        spawnVerify(repoB, ['--base', 'main', '--offline', '--json']),
      ]);
      expect(offA.status, offA.out + offA.err).toBe(EXIT.ok);
      expect(offB.status, offB.out + offB.err).toBe(EXIT.ok);
      expect(JSON.parse(offA.out).results[0].cached).toBe(true);
      expect(JSON.parse(offB.out).results[0].cached).toBe(true);

      // Two concurrent verifiers on the SAME target: second reuses the cache inside the lock so build runs once.
      const repoSame = makeBuiltRepo({ script: slowScript('S', countLog) });
      const srcS = 'window.VERSION = "conc-same";\n';
      const htmlS = renderHtml(srcS);
      commit(repoSame, {
        'lib/bundle/src/app.js': srcS,
        'lib/bundle/dist/bundle.html': htmlS,
        'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(htmlS) }) + '\n',
      }, 'commit same');
      const [s1, s2] = await Promise.all([
        spawnVerify(repoSame, ['--base', 'main', '--allow-repo-commands', '--json']),
        spawnVerify(repoSame, ['--base', 'main', '--allow-repo-commands', '--json']),
      ]);
      expect(s1.status, s1.out + s1.err).toBe(EXIT.ok);
      expect(s2.status, s2.out + s2.err).toBe(EXIT.ok);
      const cachedFlags = [JSON.parse(s1.out).results[0].cached, JSON.parse(s2.out).results[0].cached].sort();
      expect(cachedFlags).toEqual([false, true]);
      expect(fs.readFileSync(countLog, 'utf8').trim().split('\n')).toEqual(['S:start', 'S:end']);
    } finally {
      fs.rmSync(sharedStateRoot, { recursive: true, force: true });
    }
  });

  test('reaps stale cache lock from dead PID, fails closed on lock tampering and live-lock timeout', async () => {
    const repo = makeBuiltRepo();
    const src = 'window.VERSION = "lock-edge";\n';
    const html = renderHtml(src);
    commit(repo, {
      'lib/bundle/src/app.js': src,
      'lib/bundle/dist/bundle.html': html,
      'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(html) }) + '\n',
    }, 'prepare lock test');

    // Obtain a guaranteed-dead PID by spawning and awaiting a short-lived child.
    const deadProc = Bun.spawn([process.execPath, ...bunIsolationArgs(), '-e', ''], { stdout: 'ignore', stderr: 'ignore' });
    await deadProc.exited;
    const staleCacheRoot = builtCacheRoot(path.join(repo.root, 'stale-state'));
    fs.mkdirSync(staleCacheRoot, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(staleCacheRoot, '.verify.lock'),
      JSON.stringify({ host: os.hostname(), pid: deadProc.pid, nonce: '0123456789abcdef' }) + '\n',
    );
    const reaped = resolveBuilt({
      root: repo.work,
      rev: 'HEAD',
      targets: [{
        artifact: 'lib/bundle/dist/bundle.html',
        cwd: 'lib/bundle',
        command: 'node scripts/build.js',
        inputs: ['lib/bundle/src', 'lib/bundle/scripts/build.js'],
        manifest: 'lib/bundle/dist/BUILD_INFO.json',
        timeout_s: 30,
      }],
      exec: true,
      cacheRoot: staleCacheRoot,
    });
    expect(reaped[0]!.verdict).toBe('verified');
    expect(fs.existsSync(path.join(staleCacheRoot, '.verify.lock'))).toBe(false);

    // Live-held lock by another running process fails closed cleanly after lockWaitMs without throwing.
    const holder = Bun.spawn([process.execPath, ...bunIsolationArgs(), '-e', 'setTimeout(() => {}, 10000)'], { stdout: 'ignore', stderr: 'ignore' });
    try {
      const busyCacheRoot = builtCacheRoot(path.join(repo.root, 'busy-state'));
      fs.mkdirSync(busyCacheRoot, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        path.join(busyCacheRoot, '.verify.lock'),
        JSON.stringify({ host: os.hostname(), pid: holder.pid, nonce: 'fedcba9876543210' }) + '\n',
      );
      const timedOut = resolveBuilt({
        root: repo.work,
        rev: 'HEAD',
        targets: [{
          artifact: 'lib/bundle/dist/bundle.html',
          cwd: 'lib/bundle',
          command: 'node scripts/build.js',
          inputs: ['lib/bundle/src', 'lib/bundle/scripts/build.js'],
          manifest: 'lib/bundle/dist/BUILD_INFO.json',
          timeout_s: 30,
        }],
        exec: true,
        cacheRoot: busyCacheRoot,
        lockWaitMs: 120,
      });
      expect(timedOut[0]!.verdict).toBe('build-failed');
      expect(timedOut[0]!.detail).toContain('verdict cache lock');
    } finally {
      holder.kill('SIGKILL');
      await holder.exited;
    }

    // Build script that deletes .verify.lock during execution fails closed.
    const lockTamperRoot = builtCacheRoot(path.join(repo.root, 'lock-tamper-state'));
    const lockFile = path.join(lockTamperRoot, '.verify.lock');
    const repoTamper = makeBuiltRepo({
      script: `require('node:fs').rmSync(${JSON.stringify(lockFile)}, { force: true });\n` + BUILD_SCRIPT,
    });
    commit(repoTamper, {
      'lib/bundle/src/app.js': src,
      'lib/bundle/dist/bundle.html': html,
      'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(html) }) + '\n',
    }, 'tamper lock');
    const lockRes = resolveBuilt({
      root: repoTamper.work,
      rev: 'HEAD',
      targets: [{
        artifact: 'lib/bundle/dist/bundle.html',
        cwd: 'lib/bundle',
        command: 'node scripts/build.js',
        inputs: ['lib/bundle/src', 'lib/bundle/scripts/build.js'],
        manifest: 'lib/bundle/dist/BUILD_INFO.json',
        timeout_s: 30,
      }],
      exec: true,
      cacheRoot: lockTamperRoot,
    });
    expect(lockRes[0]!.verdict).toBe('build-failed');
    expect(lockRes[0]!.detail).toContain('verdict cache lock');
  });

  test('pre-read stat.size guard fails closed on oversized or size-mismatched output without reading into memory', () => {
    const sizeMismatchScript = [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "fs.mkdirSync('dist', { recursive: true });",
      "fs.writeFileSync(path.join('dist', 'bundle.html'), 'x'.repeat(512));",
    ].join('\n') + '\n';
    const repoDiff = makeBuiltRepo({ script: sizeMismatchScript });
    const s = 'window.VERSION = "size-check";\n';
    const h = renderHtml(s);
    commit(repoDiff, {
      'lib/bundle/src/app.js': s,
      'lib/bundle/dist/bundle.html': h,
      'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(h) }) + '\n',
    }, 'size mismatch');
    const diffRes = runBin(repoDiff, 'gstack-built-verify', ['--base', 'main', '--allow-repo-commands', '--json']);
    expect(diffRes.status).toBe(EXIT.fail);
    const diffParsed = JSON.parse(diffRes.out);
    expect(diffParsed.results[0].verdict).toBe('mismatched');
    expect(diffParsed.results[0].rebuilt_sha256).toBeNull();
    expect(diffParsed.results[0].detail).toContain(`size 512 != committed ${Buffer.byteLength(h)} bytes`);

    // Same-size 1-byte flip passes size guard and fails on SHA-256 comparison with rebuilt_sha256 populated.
    const repoSameSize = makeBuiltRepo();
    const s2 = 'window.VERSION = "1.0.1";\n';
    const h2 = renderHtml(s2);
    const flipped = h2.replace('1.0.1', '1.0.2');
    expect(Buffer.byteLength(flipped)).toBe(Buffer.byteLength(h2));
    commit(repoSameSize, {
      'lib/bundle/src/app.js': s2,
      'lib/bundle/dist/bundle.html': flipped,
      'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(flipped) }) + '\n',
    }, 'same-size flip');
    const flipRes = runBin(repoSameSize, 'gstack-built-verify', ['--base', 'main', '--allow-repo-commands', '--json']);
    expect(flipRes.status).toBe(EXIT.fail);
    const flipParsed = JSON.parse(flipRes.out);
    expect(flipParsed.results[0].verdict).toBe('mismatched');
    expect(flipParsed.results[0].rebuilt_sha256).toBe(sha256(h2));
    expect(flipParsed.results[0].detail).toContain('committed sha256');

    // On POSIX, a 3 GiB sparse file fails closed instantaneously without OOM or Buffer RangeError.
    if (process.platform !== 'win32') {
      const sparseBytes = 3 * 1024 * 1024 * 1024;
      const sparseScript = [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "fs.mkdirSync('dist', { recursive: true });",
        "const out = path.join('dist', 'bundle.html');",
        "fs.writeFileSync(out, '');",
        `fs.truncateSync(out, ${sparseBytes});`,
      ].join('\n') + '\n';
      const repoSparse = makeBuiltRepo({ script: sparseScript });
      commit(repoSparse, {
        'lib/bundle/src/app.js': s,
        'lib/bundle/dist/bundle.html': h,
        'lib/bundle/dist/BUILD_INFO.json': JSON.stringify({ sha256: sha256(h) }) + '\n',
      }, 'sparse 3gb output');
      const sparseRes = runBin(repoSparse, 'gstack-built-verify', ['--base', 'main', '--allow-repo-commands', '--json']);
      expect(sparseRes.status).toBe(EXIT.fail);
      const sparseParsed = JSON.parse(sparseRes.out);
      expect(sparseParsed.results[0].verdict).toBe('mismatched');
      expect(sparseParsed.results[0].rebuilt_sha256).toBeNull();
      expect(sparseParsed.results[0].detail).toContain(`size ${sparseBytes} != committed ${Buffer.byteLength(h)} bytes`);
      expect(sparseParsed.results[0].detail).toContain('exceeds');
    }
  });
});
