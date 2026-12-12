/**
 * bin/gstack-slug ↔ browse/bin/remote-slug parity.
 *
 * The bug this pins (2026-08-17, observed live in a Conductor worktree of
 * garrytan/gstack): a stray marker-bearing ancestor above the repo — an empty
 * `~/.git` directory that is not even a valid git repo — captured
 * gstack-slug's "outermost strong marker" walk-up as the project root. That
 * ancestor has no `origin` remote, so the resolver silently degraded to
 * `basename($HOME)` and emitted `SLUG=garrytan`, while remote-slug (which
 * asks git for the containing repo's remote) correctly said
 * `garrytan-gstack`. Every store keyed on the slug (decisions, timeline,
 * ceo-plans, learnings) filed into ~/.gstack/projects/garrytan/ — one bucket
 * shared by every repo under $HOME.
 *
 * The fix makes the canonical remote authoritative: gstack-slug now walks the
 * ancestor chain for the OUTERMOST dir with a `.git` entry (dir for normal
 * clones, FILE for git-worktrees) whose `origin` remote resolves, and derives
 * `owner-repo` with the exact same parse remote-slug uses. Marker-only
 * ancestors that are not remote-bearing repos can still anchor the basename
 * FALLBACK, but they can no longer shadow a real remote.
 *
 * Contracts pinned here:
 *  - Parity: for any repo (plain clone or git-worktree) whose slug derivation
 *    reaches a canonical remote, gstack-slug's SLUG equals remote-slug's
 *    output — including under a stray-marker home.
 *  - Walk-up preserved: a nested inner repo under an outer canonical-remote
 *    repo resolves to the OUTER repo's owner-repo (outermost wins), matching
 *    remote-slug run at the outer root.
 *  - Fallback preserved: a no-remote repo still resolves to its basename.
 *  - Cache self-heal: a pre-fix degraded cache entry (== the bogus marker
 *    root's basename) is rewritten to the canonical slug; legit #2212 sticky
 *    identity (repo that adopted a remote after first use) is NOT healed.
 *
 * Test pattern mirrors test/gstack-slug-cwd-walk-up.test.ts: per-test
 * tmpHome, spawnSync against the real bash scripts, fixtures on disk.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { spawnSync, type SpawnSyncReturns } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const ROOT = path.resolve(import.meta.dir, '..');
const SLUG_SCRIPT = path.join(ROOT, 'bin', 'gstack-slug');
const REMOTE_SLUG_SCRIPT = path.join(ROOT, 'browse', 'bin', 'remote-slug');

function baseEnv(tmpHome: string): Record<string, string | undefined> {
  // Drop any ambient override: a sibling test leaking GSTACK_PROJECT_SLUG in
  // a shared-process shard would flip runs into override mode.
  const { GSTACK_PROJECT_SLUG: _drop, ...ambient } = process.env;
  return { ...ambient, HOME: tmpHome, GSTACK_HOME: path.join(tmpHome, '.gstack') };
}

function runSlug(cwd: string, tmpHome: string): SpawnSyncReturns<string> {
  return spawnSync('bash', [SLUG_SCRIPT], {
    cwd,
    env: baseEnv(tmpHome),
    encoding: 'utf8',
    timeout: 10_000,
  });
}

function runRemoteSlug(cwd: string, tmpHome: string): SpawnSyncReturns<string> {
  return spawnSync('bash', [REMOTE_SLUG_SCRIPT], {
    cwd,
    env: baseEnv(tmpHome),
    encoding: 'utf8',
    timeout: 10_000,
  });
}

function slugOf(r: SpawnSyncReturns<string>): string {
  const m = r.stdout.match(/^SLUG=([^\n]*)$/m);
  return m ? m[1]! : '';
}

function git(args: string[], opts: { cwd?: string } = {}): void {
  const r = spawnSync('git', args, { encoding: 'utf8', timeout: 10_000, ...opts });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  }
}

/** git init -b main + optional origin remote. Returns the repo path. */
function makeRepo(dir: string, originUrl?: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(['init', '-q', '-b', 'main', dir]);
  if (originUrl) git(['-C', dir, 'remote', 'add', 'origin', originUrl]);
  return dir;
}

function encodedCacheKey(absPath: string): string {
  return absPath.replace(/\//g, '_');
}

/** Assert both scripts succeed in `cwd` and emit the same slug. */
function expectParity(cwd: string, tmpHome: string, expected: string): void {
  const gstack = runSlug(cwd, tmpHome);
  const remote = runRemoteSlug(cwd, tmpHome);
  expect(gstack.status).toBe(0);
  expect(remote.status).toBe(0);
  const remoteOut = remote.stdout.trim();
  expect(slugOf(gstack)).toBe(expected);
  expect(remoteOut).toBe(expected);
  expect(slugOf(gstack)).toBe(remoteOut);
}

describe('gstack-slug ↔ remote-slug parity', () => {
  let tmpHome: string;
  let fixtures: string;

  beforeEach(() => {
    // realpathSync: macOS tmpdir is a symlink (/var -> /private/var); the
    // scripts key their cache and walk on the resolved cwd.
    tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'slug-parity-home-')));
    fixtures = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'slug-parity-fix-')));
  });

  afterEach(() => {
    try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(fixtures, { recursive: true, force: true }); } catch {}
  });

  test('plain clone, https remote WITH .git suffix — identical owner-repo slug', () => {
    const repo = makeRepo(path.join(fixtures, 'proj'), 'https://github.com/acme/widgets.git');
    expectParity(repo, tmpHome, 'acme-widgets');
  });

  test('plain clone, https remote WITHOUT .git suffix (live-bug URL shape) — identical slug', () => {
    const repo = makeRepo(path.join(fixtures, 'proj'), 'https://github.com/garrytan/gstack');
    expectParity(repo, tmpHome, 'garrytan-gstack');
  });

  test('plain clone, scp-like ssh remote — identical owner-repo slug', () => {
    const repo = makeRepo(path.join(fixtures, 'proj'), 'git@github.com:acme/widgets.git');
    expectParity(repo, tmpHome, 'acme-widgets');
  });

  test('git-worktree of a clone (.git FILE, the Conductor shape) — identical slug', () => {
    const main = makeRepo(path.join(fixtures, 'main-clone'), 'https://github.com/garrytan/gstack');
    git(['-C', main, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
    const wt = path.join(fixtures, 'wt');
    git(['-C', main, 'worktree', 'add', '-q', wt, '-b', 'feature-branch']);
    // Sanity: worktree roots carry a .git FILE, not a directory.
    expect(fs.statSync(path.join(wt, '.git')).isFile()).toBe(true);
    expectParity(wt, tmpHome, 'garrytan-gstack');
  });

  test('LIVE BUG SHAPE: stray empty .git on an ancestor "home" no longer degrades the slug', () => {
    // The exact 2026-08-17 reproduction: an ancestor dir with an empty .git
    // (not a valid repo, no origin) above a canonical-remote worktree.
    const strayHome = path.join(fixtures, 'strayhome');
    fs.mkdirSync(path.join(strayHome, '.git'), { recursive: true }); // empty — invalid repo
    const main = makeRepo(
      path.join(strayHome, 'conductor', 'workspaces', 'gstack', 'main-clone'),
      'https://github.com/garrytan/gstack',
    );
    git(['-C', main, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
    const wt = path.join(strayHome, 'conductor', 'workspaces', 'gstack', 'beirut-v4');
    git(['-C', main, 'worktree', 'add', '-q', wt, '-b', 'gstack-fix-wave']);

    // Both the plain clone and the worktree must resolve to owner-repo — the
    // pre-fix resolver emitted `strayhome` (the marker root's basename) here.
    expectParity(main, tmpHome, 'garrytan-gstack');
    expectParity(wt, tmpHome, 'garrytan-gstack');
    expect(slugOf(runSlug(wt, tmpHome))).not.toBe('strayhome');
  });

  test('walk-up preserved: nested inner repo (no remote) resolves to the OUTER repo slug', () => {
    const outer = makeRepo(path.join(fixtures, 'outer'), 'git@github.com:acme/outer.git');
    const inner = makeRepo(path.join(outer, 'vendor', 'inner'));

    const gstack = runSlug(inner, tmpHome);
    expect(gstack.status).toBe(0);
    // Outermost remote-bearing repo wins — same answer as remote-slug asked
    // at the outer root. (remote-slug asked from INSIDE the inner repo can't
    // see past the inner .git — its remote derivation does not succeed there,
    // so the parity clause doesn't apply; the walk-up contract does.)
    expect(slugOf(gstack)).toBe('acme-outer');
    expect(runRemoteSlug(outer, tmpHome).stdout.trim()).toBe('acme-outer');
  });

  test('walk-up preserved: nested inner repo WITH its own remote still resolves to the OUTER repo slug', () => {
    const outer = makeRepo(path.join(fixtures, 'outer'), 'git@github.com:acme/outer.git');
    const inner = makeRepo(path.join(outer, 'vendor', 'inner'), 'git@github.com:acme/inner.git');

    const gstack = runSlug(inner, tmpHome);
    expect(gstack.status).toBe(0);
    // Outermost wins — unchanged from the pre-fix walk-up semantics.
    expect(slugOf(gstack)).toBe('acme-outer');
  });

  test('fallback unchanged: no-remote repo resolves to its basename (and remote-slug agrees)', () => {
    const repo = makeRepo(path.join(fixtures, 'lonely'));
    const gstack = runSlug(repo, tmpHome);
    expect(gstack.status).toBe(0);
    expect(slugOf(gstack)).toBe('lonely');
    // remote-slug's own no-remote fallback is basename(toplevel) — parity
    // holds incidentally on this shape too.
    expect(runRemoteSlug(repo, tmpHome).stdout.trim()).toBe('lonely');
  });

  test('cache self-heal: a pre-fix degraded cache entry is rewritten to the canonical slug', () => {
    const strayHome = path.join(fixtures, 'strayhome');
    fs.mkdirSync(path.join(strayHome, '.git'), { recursive: true });
    const repo = makeRepo(path.join(strayHome, 'git', 'proj'), 'https://github.com/garrytan/gstack');

    // Pre-seed the cache with the pre-fix degraded value: the bogus marker
    // root's basename (what the old resolver computed and cached).
    const cacheDir = path.join(tmpHome, '.gstack', 'slug-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const cacheFile = path.join(cacheDir, encodedCacheKey(repo));
    fs.writeFileSync(cacheFile, 'strayhome');

    const gstack = runSlug(repo, tmpHome);
    expect(gstack.status).toBe(0);
    expect(slugOf(gstack)).toBe('garrytan-gstack');
    // The cache file itself must have been overwritten (self-healing).
    expect(fs.readFileSync(cacheFile, 'utf8').trim()).toBe('v2:garrytan-gstack');
  });

  test('hostile origin `url = ..` cannot become a ".." slug — basename fallback holds', () => {
    // git accepts `..` as a remote URL; the sed parse passes it through
    // unchanged, so unguarded it becomes SLUG=".." — filing state one level
    // ABOVE ~/.gstack/projects/ (confined to ~/.gstack, but still traversal).
    // The dot-only guard rejects it and the basename fallback anchors identity.
    const repo = makeRepo(path.join(fixtures, 'dotty'), '..');
    const r = runSlug(repo, tmpHome);
    expect(r.status).toBe(0);
    expect(slugOf(r)).toBe('dotty');
    // The cache must hold the healed value, never the dot slug.
    const cacheFile = path.join(tmpHome, '.gstack', 'slug-cache', encodedCacheKey(repo));
    expect(fs.readFileSync(cacheFile, 'utf8').trim()).toBe('v2:dotty');
  });

  test('package.json wrapper root (no .git): sticky basename slug is PRESERVED — heal is stray-repo-shape only', () => {
    // Legit #2212 shape: a monorepo wrapper anchored by package.json used
    // gstack before an inner dir grew a remote-bearing repo. The degraded-
    // ancestor heal must NOT fire here — it is restricted to marker roots
    // anchored by a .git entry whose origin does NOT resolve (the live-bug
    // stray-repo shape).
    const wrapper = path.join(fixtures, 'wrapperproj');
    fs.mkdirSync(wrapper, { recursive: true });
    fs.writeFileSync(path.join(wrapper, 'package.json'), '{"name":"wrapper"}\n');
    const inner = makeRepo(path.join(wrapper, 'apps', 'web'), 'https://github.com/acme/web.git');

    const cacheDir = path.join(tmpHome, '.gstack', 'slug-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const cacheFile = path.join(cacheDir, encodedCacheKey(inner));
    fs.writeFileSync(cacheFile, 'wrapperproj');

    const r = runSlug(inner, tmpHome);
    expect(r.status).toBe(0);
    expect(slugOf(r)).toBe('wrapperproj'); // NOT healed to acme-web
    expect(fs.readFileSync(cacheFile, 'utf8').trim()).toBe('v2:wrapperproj');
  });

  test('sticky identity preserved (#2212): repo that adopted a remote after first use is NOT healed', () => {
    // Legit sticky shape: the repo itself is the marker root (REMOTE_ROOT ==
    // PROJECT_ROOT) and its cached identity is its pre-origin basename slug.
    const repo = makeRepo(path.join(fixtures, 'stickyproj'), 'https://github.com/x/y.git');
    const cacheDir = path.join(tmpHome, '.gstack', 'slug-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const cacheFile = path.join(cacheDir, encodedCacheKey(repo));
    fs.writeFileSync(cacheFile, 'stickyproj');

    const gstack = runSlug(repo, tmpHome);
    expect(gstack.status).toBe(0);
    expect(slugOf(gstack)).toBe('stickyproj');
    expect(fs.readFileSync(cacheFile, 'utf8').trim()).toBe('v2:stickyproj');
  });
  // ── Nested-group remotes (#3003) ─────────────────────────────────────────

  const VECTORS: Array<{ url: string; slug: string }> = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'remote-identity-vectors.json'), 'utf8'),
  );
  const vectorSlug = (url: string): string => VECTORS.find((v) => v.url === url)!.slug;

  test('2/3/4-segment ssh+https remotes: both bins agree with the golden vectors', () => {
    const urls = [
      'https://github.com/garrytan/gstack.git',
      'git@github.com:garrytan/gstack.git',
      'https://gitlab.com/customer-a/product/repo.git',
      'git@gitlab.com:customer-a/product/repo.git',
      'ssh://git@gitlab.com:2222/customer-a/product/repo.git',
      'https://gitlab.com/customer-b/product/repo.git',
      'git@gitlab.example.com:group/sub/team/repo.git',
      'https://gitlab.example.com/group/sub/team/repo',
    ];
    urls.forEach((url, i) => {
      const repo = makeRepo(path.join(fixtures, `nested-${i}`), url);
      expectParity(repo, tmpHome, vectorSlug(url));
    });
    // Same nested repo over ssh, https and ssh:// with a port → one bucket;
    // a sibling group's repo with the same last two segments → a different one.
    expect(vectorSlug('git@gitlab.com:customer-a/product/repo.git'))
      .toBe(vectorSlug('ssh://git@gitlab.com:2222/customer-a/product/repo.git'));
    expect(vectorSlug('https://gitlab.com/customer-b/product/repo.git'))
      .not.toBe(vectorSlug('https://gitlab.com/customer-a/product/repo.git'));
  });

  test('pre-populated unversioned cache of a nested repo moves once, prints one notice, then stays git-free', () => {
    const repo = makeRepo(path.join(fixtures, 'nested-cached'), 'git@gitlab.com:customer-a/product/repo.git');
    const cacheDir = path.join(tmpHome, '.gstack', 'slug-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const cacheFile = path.join(cacheDir, encodedCacheKey(repo));
    fs.writeFileSync(cacheFile, 'product-repo'); // pre-#3003 sticky value
    fs.mkdirSync(path.join(tmpHome, '.gstack', 'projects', 'product-repo', 'checkpoints'), { recursive: true });

    const first = runSlug(repo, tmpHome);
    expect(first.status).toBe(0);
    expect(slugOf(first)).toBe('product-repo-5eca1fe041984543');
    expect(fs.readFileSync(cacheFile, 'utf8')).toBe('v2:product-repo-5eca1fe041984543');
    expect(first.stderr).toContain(
      'gstack now files this project under projects/product-repo-5eca1fe041984543; earlier data is still in projects/product-repo',
    );
    // The old bucket is left in place, never moved or deleted.
    expect(fs.existsSync(path.join(tmpHome, '.gstack', 'projects', 'product-repo', 'checkpoints'))).toBe(true);

    // Second resolve: a v2 cache hit — no notice and no remote lookup.
    const shimDir = path.join(fixtures, 'git-shim');
    fs.mkdirSync(shimDir, { recursive: true });
    const realGit = spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8', timeout: 10_000 }).stdout.trim();
    const log = path.join(fixtures, 'git-calls.log');
    fs.writeFileSync(path.join(shimDir, 'git'), `#!/usr/bin/env bash\necho "$*" >> "${log}"\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
    const second = spawnSync('bash', [SLUG_SCRIPT], {
      cwd: repo,
      env: { ...baseEnv(tmpHome), PATH: `${shimDir}:${process.env.PATH}` },
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(slugOf(second)).toBe('product-repo-5eca1fe041984543');
    expect(second.stderr).toBe('');
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
    expect(calls).not.toContain('remote get-url');
  });

  test('unversioned sticky identity of a nested repo that is NOT the old last-two slug is kept (#2212)', () => {
    const repo = makeRepo(path.join(fixtures, 'stickynested'), 'https://gitlab.com/customer-a/product/repo.git');
    const cacheDir = path.join(tmpHome, '.gstack', 'slug-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const cacheFile = path.join(cacheDir, encodedCacheKey(repo));
    fs.writeFileSync(cacheFile, 'stickynested');
    const r = runSlug(repo, tmpHome);
    expect(slugOf(r)).toBe('stickynested');
    expect(fs.readFileSync(cacheFile, 'utf8')).toBe('v2:stickynested');
    expect(r.stderr).toBe('');
  });

  test('--identity prints the canonical remote without credentials, and nothing on disk holds them', () => {
    const user = 'ci-bot';
    const secret = ['sentinel', 'tok', '81274'].join('-');
    const repo = makeRepo(path.join(fixtures, 'creds'), `https://${user}:${secret}@GitLab.com:8443/customer-a/product/repo.git`);
    const r = spawnSync('bash', [SLUG_SCRIPT, '--identity'], { cwd: repo, env: baseEnv(tmpHome), encoding: 'utf8', timeout: 10_000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('PROJECT_REMOTE=gitlab.com/customer-a/product/repo\n');
    expect(r.stdout).toContain('SLUG=product-repo-5eca1fe041984543\n');
    expect(r.stdout).toContain('LEGACY_SLUG=product-repo\n');
    expect(r.stdout + r.stderr).not.toContain(secret);
    const stateFiles = spawnSync('grep', ['-rl', secret, path.join(tmpHome, '.gstack')], { encoding: 'utf8', timeout: 10_000 });
    expect(stateFiles.stdout).toBe('');
  });

  test('GSTACK_PROJECT_SLUG of "." or ".." is ignored instead of escaping projects/', () => {
    const repo = makeRepo(path.join(fixtures, 'pinned'), 'https://github.com/acme/pinned.git');
    for (const pin of ['.', '..', '/..']) {
      const r = spawnSync('bash', [SLUG_SCRIPT], {
        cwd: repo,
        env: { ...baseEnv(tmpHome), GSTACK_PROJECT_SLUG: pin },
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(slugOf(r)).toBe('acme-pinned');
    }
  });
});

// G2 (#2767): the sticky slug cache was keyed on pwd, so a linked worktree
// resolved its slug fresh from the remote while the main checkout kept its
// sticky pre-remote identity, splitting learnings and checkpoints into two
// buckets. The cache is now keyed on the git common dir in both gstack-slug
// and lib/bin-context.ts, and --adopt-legacy --from merges a former bucket.
describe('G2: linked worktrees share the main checkout identity', () => {
  let tmpHome: string;
  let fixtures: string;
  beforeEach(() => {
    tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'slug-wt-home-')));
    fixtures = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'slug-wt-fix-')));
  });
  afterEach(() => {
    try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(fixtures, { recursive: true, force: true }); } catch {}
  });

  const state = () => path.join(tmpHome, '.gstack');
  const runIn = (cwd: string, args: string[]) => spawnSync('bash', [SLUG_SCRIPT, ...args], {
    cwd, env: baseEnv(tmpHome), encoding: 'utf8', timeout: 10_000,
  });

  /** Main checkout that used gstack before adopting a remote, plus a linked worktree. */
  function stickyRepoWithWorktree(): { main: string; wt: string } {
    const main = makeRepo(path.join(fixtures, 'myproj'));
    git(['-C', main, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
    expect(slugOf(runSlug(main, tmpHome))).toBe('myproj');
    git(['-C', main, 'remote', 'add', 'origin', 'git@github.com:someowner/myproj.git']);
    const wt = path.join(fixtures, 'myproj-wt');
    git(['-C', main, 'worktree', 'add', '-q', '-b', 'feature', wt]);
    return { main, wt };
  }

  test('a linked worktree resolves the main checkout sticky slug (bash and TS agree)', async () => {
    const { main, wt } = stickyRepoWithWorktree();
    expect(slugOf(runSlug(wt, tmpHome))).toBe('myproj');
    expect(slugOf(runSlug(path.join(main), tmpHome))).toBe('myproj');
    const { slugFromEnvironment, readVersionedSlugCache } = await import('../lib/bin-context');
    expect(readVersionedSlugCache(state(), wt)).toBe('myproj');
    expect(slugFromEnvironment(state(), wt)).toBe('myproj');
  });

  test('disagreeing pre-upgrade caches: the main checkout wins and the former bucket is named', () => {
    const { main, wt } = stickyRepoWithWorktree();
    const cacheDir = path.join(state(), 'slug-cache');
    fs.writeFileSync(path.join(cacheDir, encodedCacheKey(wt)), 'v2:someowner-myproj');
    fs.rmSync(path.join(cacheDir, encodedCacheKey(path.join(main, '.git'))), { force: true });
    fs.mkdirSync(path.join(state(), 'projects', 'someowner-myproj'), { recursive: true });
    fs.writeFileSync(path.join(state(), 'projects', 'someowner-myproj', 'learnings.jsonl'), '{"key":"a"}\n');
    expect(slugOf(runSlug(wt, tmpHome))).toBe('myproj');
    expect(runIn(wt, ['--get', 'FORMER_SLUGS']).stdout).toBe('someowner-myproj\n');
    expect(runIn(main, ['--get', 'FORMER_SLUGS']).stdout).toBe('someowner-myproj\n');
    expect(runIn(wt, ['--adopt-legacy', '--dismiss', 'someowner-myproj']).status).toBe(0);
    expect(runIn(wt, ['--get', 'FORMER_SLUGS']).stdout).toBe('');
    expect(fs.existsSync(path.join(state(), 'projects', 'someowner-myproj', 'learnings.jsonl'))).toBe(true);
  });

  test('--adopt-legacy --from merges JSONL with de-duplication, copies missing files, lists conflicts, and reruns idempotently', () => {
    const { wt } = stickyRepoWithWorktree();
    const from = path.join(state(), 'projects', 'someowner-myproj');
    const to = path.join(state(), 'projects', 'myproj');
    fs.mkdirSync(path.join(from, 'checkpoints'), { recursive: true });
    fs.mkdirSync(path.join(to, 'checkpoints'), { recursive: true });
    fs.writeFileSync(path.join(to, 'learnings.jsonl'), '{"key":"a"}\n{"key":"b"}\n');
    fs.writeFileSync(path.join(from, 'learnings.jsonl'), '{"key":"b"}\n{"key":"c"}\n');
    fs.writeFileSync(path.join(from, 'timeline.jsonl'), '{"event":"x"}\n');
    fs.writeFileSync(path.join(to, 'checkpoints', 'cp.md'), 'main version\n');
    fs.writeFileSync(path.join(from, 'checkpoints', 'cp.md'), 'worktree version\n');
    fs.writeFileSync(path.join(state(), 'projects', 'myproj', '.former-slugs'), 'someowner-myproj\n');

    const first = runIn(wt, ['--adopt-legacy', '--from', 'someowner-myproj']);
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('migrated 2, pending 0, conflicting 1, unchanged 0');
    expect(first.stdout).toContain('checkpoints/cp.md');
    expect(fs.readFileSync(path.join(to, 'learnings.jsonl'), 'utf8')).toBe('{"key":"a"}\n{"key":"b"}\n{"key":"c"}\n');
    expect(fs.readFileSync(path.join(to, 'timeline.jsonl'), 'utf8')).toBe('{"event":"x"}\n');
    expect(fs.readFileSync(path.join(to, 'checkpoints', 'cp.md'), 'utf8')).toBe('main version\n');
    expect(fs.readFileSync(path.join(from, 'learnings.jsonl'), 'utf8')).toBe('{"key":"b"}\n{"key":"c"}\n');
    expect(runIn(wt, ['--get', 'FORMER_SLUGS']).stdout).toBe('');

    const again = runIn(wt, ['--adopt-legacy', '--from', 'someowner-myproj']);
    expect(again.stdout).toContain('migrated 0, pending 0, conflicting 1, unchanged 2');
    expect(fs.readFileSync(path.join(to, 'learnings.jsonl'), 'utf8')).toBe('{"key":"a"}\n{"key":"b"}\n{"key":"c"}\n');
  });
});


// ── v3 cross-repo slug isolation, ownership & v2 compatibility ───────────────
describe('v3 cross-repo slug isolation, ownership & v2 compatibility', () => {
  const ROOT_DIR = path.resolve(import.meta.dir, '..');
  const GSTACK_SLUG = path.join(ROOT_DIR, 'bin', 'gstack-slug');
  const LEARN_LOG = path.join(ROOT_DIR, 'bin', 'gstack-learnings-log');
  const LEARN_SEARCH = path.join(ROOT_DIR, 'bin', 'gstack-learnings-search');
  const SKILL_START = path.join(ROOT_DIR, 'bin', 'gstack-skill-start');
  const GIT_FAST = path.join(ROOT_DIR, 'bin', 'gstack-git-fast.sh');
  const BASELINE_COMMIT = 'df6120112a44bd54707c3e0b8444c4b93e6b4c53';

  let isoTmp: string;
  let isoHome: string;
  let isoState: string;

  beforeEach(() => {
    isoTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-a05-')));
    isoHome = path.join(isoTmp, 'home');
    isoState = path.join(isoHome, '.gstack');
    fs.mkdirSync(isoState, { recursive: true });
    // Explicitly disable cross-project sharing to test strict project isolation.
    fs.writeFileSync(path.join(isoState, 'config.yaml'), 'cross_project_learnings: false\n');
  });

  afterEach(() => {
    fs.rmSync(isoTmp, { recursive: true, force: true });
  });

  function isoEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    const { GSTACK_PROJECT_SLUG: _1, GSTACK_HOME: _2, GSTACK_STATE_ROOT: _3, ...rest } = process.env;
    return { ...rest, HOME: isoHome, GSTACK_HOME: isoState, ...extra };
  }

  function makeGitRepo(relDir: string, remoteUrl?: string): string {
    const dir = path.join(isoTmp, relDir);
    fs.mkdirSync(dir, { recursive: true });
    expect(spawnSync('git', ['init', '-q', '-b', 'main', dir], { encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
    if (remoteUrl) {
      expect(spawnSync('git', ['-C', dir, 'remote', 'add', 'origin', remoteUrl], { encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
    }
    return dir;
  }

  function bashSlugIn(cwd: string, extraArgs: string[] = []): { status: number | null; stdout: string; stderr: string; slug: string } {
    const r = spawnSync('bash', [GSTACK_SLUG, ...extraArgs], {
      cwd,
      env: isoEnv(),
      encoding: 'utf8',
      timeout: 30_000,
    });
    const m = r.stdout.match(/^SLUG=(.+)$/m);
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, slug: m ? m[1].trim() : '' };
  }

  test('cross-version compatibility: df61201 v2 readers read state written by v3 for normal and colliding repos', async () => {
    const { slugFromEnvironment } = await import('../lib/bin-context');
    const a = makeGitRepo('xver/one/app');
    const b = makeGitRepo('xver/two/app');

    // Write state with new v3 code (Bash for a, TS for b).
    const slugA = bashSlugIn(a).slug;
    const slugB = slugFromEnvironment(isoState, b);
    expect(slugA).toBe('app');
    expect(slugB).toMatch(/^app-[0-9a-f]{8}$/);
    expect(slugB).not.toBe(slugA);

    // Top-level v2 cache entries MUST remain exact "v2:<slug>" for older installs.
    const v2A = path.join(isoState, 'slug-cache', path.join(a, '.git').replace(/\//g, '_'));
    const v2B = path.join(isoState, 'slug-cache', path.join(b, '.git').replace(/\//g, '_'));
    expect(fs.readFileSync(v2A, 'utf8')).toBe(`v2:${slugA}`);
    expect(fs.readFileSync(v2B, 'utf8')).toBe(`v2:${slugB}`);

    // v3 cache entries and .repo-identity files exist alongside v2.
    expect(fs.readFileSync(path.join(isoState, 'projects', slugA, '.repo-identity'), 'utf8').trim()).toBe(`git:${path.join(a, '.git')}`);
    expect(fs.readFileSync(path.join(isoState, 'projects', slugB, '.repo-identity'), 'utf8').trim()).toBe(`git:${path.join(b, '.git')}`);

    // If git history includes baseline commit df61201, execute its actual Bash + TS readers.
    const hasBaseline = spawnSync('git', ['-C', ROOT_DIR, 'cat-file', '-t', BASELINE_COMMIT], { encoding: 'utf8', timeout: 10_000 }).stdout.trim() === 'commit';
    if (hasBaseline) {
      const oldDir = path.join(isoTmp, 'old-df61201');
      fs.mkdirSync(path.join(oldDir, 'bin'), { recursive: true });
      fs.mkdirSync(path.join(oldDir, 'lib'), { recursive: true });
      for (const rel of [
        'bin/gstack-slug',
        'bin/gstack-remote-identity.sh',
        'bin/gstack-state-root.sh',
        'bin/gstack-git-fast.sh',
        'lib/bin-context.ts',
        'lib/remote-identity.ts',
        'lib/state-root.ts',
      ]) {
        const show = spawnSync('git', ['-C', ROOT_DIR, 'show', `${BASELINE_COMMIT}:${rel}`], { encoding: 'utf8', timeout: 10_000 });
        expect(show.status).toBe(0);
        const dest = path.join(oldDir, rel);
        fs.writeFileSync(dest, show.stdout);
        if (rel.startsWith('bin/')) fs.chmodSync(dest, 0o755);
      }

      // Old df61201 Bash gstack-slug reads both v2 entries cleanly.
      const oldA = spawnSync('bash', [path.join(oldDir, 'bin', 'gstack-slug'), '--get', 'SLUG'], { cwd: a, env: isoEnv(), encoding: 'utf8', timeout: 15_000 });
      const oldB = spawnSync('bash', [path.join(oldDir, 'bin', 'gstack-slug'), '--get', 'SLUG'], { cwd: b, env: isoEnv(), encoding: 'utf8', timeout: 15_000 });
      expect(oldA.status).toBe(0);
      expect(oldB.status).toBe(0);
      expect(oldA.stdout.trim()).toBe(slugA);
      expect(oldB.stdout.trim()).toBe(slugB);

      // Old df61201 TS readVersionedSlugCache + slugFromEnvironment read both cleanly.
      const oldTs = spawnSync(
        'bun',
        [
          '-e',
          `import { readVersionedSlugCache, slugFromEnvironment } from ${JSON.stringify(path.join(oldDir, 'lib', 'bin-context.ts'))};
           console.log(JSON.stringify({
             ra: readVersionedSlugCache(${JSON.stringify(isoState)}, ${JSON.stringify(a)}),
             rb: readVersionedSlugCache(${JSON.stringify(isoState)}, ${JSON.stringify(b)}),
             sa: slugFromEnvironment(${JSON.stringify(isoState)}, ${JSON.stringify(a)}),
             sb: slugFromEnvironment(${JSON.stringify(isoState)}, ${JSON.stringify(b)}),
           }));`,
        ],
        { cwd: a, env: isoEnv(), encoding: 'utf8', timeout: 15_000 },
      );
      expect(oldTs.status, oldTs.stderr).toBe(0);
      expect(JSON.parse(oldTs.stdout.trim())).toEqual({ ra: slugA, rb: slugB, sa: slugA, sb: slugB });
    }
  });

  test('sticky v2 app + later remote me/app stays app across Bash and TS (and moving a local-only folder changes identity)', async () => {
    const { slugFromEnvironment, readVersionedSlugCache } = await import('../lib/bin-context');
    const repo = makeGitRepo('sticky/app');

    // Seed pre-upgrade v2 cache and existing project data (no .repo-identity yet).
    const cacheDir = path.join(isoState, 'slug-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, path.join(repo, '.git').replace(/\//g, '_')), 'v2:app');
    const appDir = path.join(isoState, 'projects', 'app');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, 'learnings.jsonl'), '{"key":"existing","insight":"keep me"}\n');

    // Repo later adds origin https://example.com/me/app.git (which would derive me-app if re-derived).
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://example.com/me/app.git'], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);

    // Bash migration seeds v3 from v2, preserves "app", claims .repo-identity, and preserves learnings.
    expect(bashSlugIn(repo).slug).toBe('app');
    expect(slugFromEnvironment(isoState, repo)).toBe('app');
    expect(readVersionedSlugCache(isoState, repo)).toBe('app');
    expect(fs.readFileSync(path.join(appDir, '.repo-identity'), 'utf8').trim()).toBe('remote:example.com/me/app');
    expect(fs.readFileSync(path.join(appDir, 'learnings.jsonl'), 'utf8')).toContain('keep me');

    // Separate home: TS-first migration also stays "app".
    const tsState = path.join(isoTmp, 'ts-sticky-state');
    fs.mkdirSync(path.join(tsState, 'slug-cache'), { recursive: true });
    fs.writeFileSync(path.join(tsState, 'slug-cache', path.join(repo, '.git').replace(/\//g, '_')), 'v2:app');
    fs.mkdirSync(path.join(tsState, 'projects', 'app'), { recursive: true });
    fs.writeFileSync(path.join(tsState, 'projects', 'app', 'learnings.jsonl'), '{"key":"ts-keep"}\n');
    expect(slugFromEnvironment(tsState, repo)).toBe('app');
    expect(fs.readFileSync(path.join(tsState, 'projects', 'app', '.repo-identity'), 'utf8').trim()).toBe('remote:example.com/me/app');

    // Moving a local-only folder (no remote) changes its git common-dir identity and isolates into a new bucket.
    const moveState = path.join(isoTmp, 'move-state');
    fs.mkdirSync(moveState, { recursive: true });
    const origLocal = makeGitRepo('move-orig/localonly');
    expect(slugFromEnvironment(moveState, origLocal)).toBe('localonly');
    const movedLocal = path.join(isoTmp, 'move-dest', 'localonly');
    fs.mkdirSync(path.dirname(movedLocal), { recursive: true });
    fs.renameSync(origLocal, movedLocal);
    const afterMove = slugFromEnvironment(moveState, movedLocal);
    expect(afterMove).toMatch(/^localonly-[0-9a-f]{8}$/);
    expect(afterMove).not.toBe('localonly');
  });

  test('colliding local "app" repos isolate in both launch orders, Bash-first and TS-first, with zero learnings leakage', async () => {
    const { slugFromEnvironment, readVersionedSlugCache } = await import('../lib/bin-context');
    const { collisionSlug, normalizeIdentityPath } = await import('../lib/remote-identity');

    for (const order of ['AB', 'BA'] as const) {
      for (const starter of ['bash', 'ts'] as const) {
        const subState = path.join(isoTmp, `local-${order}-${starter}`);
        fs.mkdirSync(subState, { recursive: true });
        fs.writeFileSync(path.join(subState, 'config.yaml'), 'cross_project_learnings: false\n');
        const repoA = makeGitRepo(`loc-${order}-${starter}/one/app`);
        const repoB = makeGitRepo(`loc-${order}-${starter}/two/app`);
        const [first, second] = order === 'AB' ? [repoA, repoB] : [repoB, repoA];

        const runBash = (cwd: string) => {
          const r = spawnSync('bash', [GSTACK_SLUG], { cwd, env: isoEnv({ GSTACK_HOME: subState }), encoding: 'utf8', timeout: 30_000 });
          expect(r.status, r.stderr).toBe(0);
          return r.stdout.match(/^SLUG=(.+)$/m)![1].trim();
        };

        const s1 = starter === 'bash' ? runBash(first) : slugFromEnvironment(subState, first);
        const s2 = starter === 'bash' ? runBash(second) : slugFromEnvironment(subState, second);
        expect(s1).toBe('app');
        const expectedSecond = collisionSlug('app', `git:${normalizeIdentityPath(path.join(second, '.git'))}`);
        expect(s2).toBe(expectedSecond);
        expect(s2).not.toBe(s1);

        // Cross-check the other runtime agrees identically.
        expect(starter === 'bash' ? slugFromEnvironment(subState, first) : runBash(first)).toBe(s1);
        expect(starter === 'bash' ? slugFromEnvironment(subState, second) : runBash(second)).toBe(s2);
        expect(readVersionedSlugCache(subState, first)).toBe(s1);
        expect(readVersionedSlugCache(subState, second)).toBe(s2);

        // Log an observed learning in first; search in second must return empty (zero cross-repo leak).
        const logRes = spawnSync(
          'bash',
          [LEARN_LOG, JSON.stringify({ skill: 'qa', type: 'pattern', key: `only-${order}-${starter}`, insight: 'Secret repo-one QA pattern', confidence: 9, source: 'observed' })],
          { cwd: first, env: isoEnv({ GSTACK_HOME: subState }), encoding: 'utf8', timeout: 30_000 },
        );
        expect(logRes.status, logRes.stderr).toBe(0);
        const searchSecond = spawnSync('bash', [LEARN_SEARCH, '--query', 'Secret'], {
          cwd: second,
          env: isoEnv({ GSTACK_HOME: subState }),
          encoding: 'utf8',
          timeout: 30_000,
        });
        expect(searchSecond.status, searchSecond.stderr).toBe(0);
        expect(searchSecond.stdout).toBe('');
      }
    }
  });

  test('colliding configured origins case/forms-ui vs case-forms/ui isolate in both launch orders, Bash-first and TS-first', async () => {
    const { slugFromEnvironment, readVersionedSlugCache } = await import('../lib/bin-context');
    const { collisionSlug, remoteIdentity } = await import('../lib/remote-identity');

    for (const order of ['AB', 'BA'] as const) {
      for (const starter of ['bash', 'ts'] as const) {
        const subState = path.join(isoTmp, `rem-${order}-${starter}`);
        fs.mkdirSync(subState, { recursive: true });
        fs.writeFileSync(path.join(subState, 'config.yaml'), 'cross_project_learnings: false\n');
        const urlA = 'https://example.com/case/forms-ui.git';
        const urlB = 'https://example.com/case-forms/ui.git';
        const repoA = makeGitRepo(`rem-${order}-${starter}/repo-a`, urlA);
        const repoB = makeGitRepo(`rem-${order}-${starter}/repo-b`, urlB);
        const [first, second, secondUrl] = order === 'AB' ? [repoA, repoB, urlB] : [repoB, repoA, urlA];

        const runBash = (cwd: string) => {
          const r = spawnSync('bash', [GSTACK_SLUG], { cwd, env: isoEnv({ GSTACK_HOME: subState }), encoding: 'utf8', timeout: 30_000 });
          expect(r.status, r.stderr).toBe(0);
          return r.stdout.match(/^SLUG=(.+)$/m)![1].trim();
        };

        const s1 = starter === 'bash' ? runBash(first) : slugFromEnvironment(subState, first);
        const s2 = starter === 'bash' ? runBash(second) : slugFromEnvironment(subState, second);
        expect(s1).toBe('case-forms-ui');
        expect(s2).toBe(collisionSlug('case-forms-ui', remoteIdentity(secondUrl, second)));
        expect(s2).not.toBe(s1);

        // Cross-runtime parity + hook cache verification.
        expect(starter === 'bash' ? slugFromEnvironment(subState, first) : runBash(first)).toBe(s1);
        expect(starter === 'bash' ? slugFromEnvironment(subState, second) : runBash(second)).toBe(s2);
        expect(readVersionedSlugCache(subState, first)).toBe(s1);
        expect(readVersionedSlugCache(subState, second)).toBe(s2);
      }
    }
  });

  test('concurrent first-use of two colliding repos atomically assigns distinct stable slugs with zero temp/lock leftovers', async () => {
    const repoA = makeGitRepo('race/one/app');
    const repoB = makeGitRepo('race/two/app');
    const tsHelper = `import { slugFromEnvironment } from ${JSON.stringify(path.join(ROOT_DIR, 'lib', 'bin-context.ts'))}; console.log(slugFromEnvironment(${JSON.stringify(isoState)}, process.cwd()));`;

    const spawnOne = (cwd: string, kind: 'bash' | 'ts') => {
      const cmd = kind === 'bash' ? ['bash', GSTACK_SLUG, '--get', 'SLUG'] : ['bun', '-e', tsHelper];
      const proc = Bun.spawn(cmd, { cwd, env: isoEnv() as Record<string, string>, stdout: 'pipe', stderr: 'pipe' });
      return proc.exited.then(async (code) => ({
        cwd,
        code,
        out: (await new Response(proc.stdout).text()).trim(),
        err: await new Response(proc.stderr).text(),
      }));
    };

    const jobs = [
      spawnOne(repoA, 'bash'),
      spawnOne(repoB, 'bash'),
      spawnOne(repoA, 'ts'),
      spawnOne(repoB, 'ts'),
      spawnOne(repoA, 'bash'),
      spawnOne(repoB, 'ts'),
      spawnOne(repoA, 'ts'),
      spawnOne(repoB, 'bash'),
    ];
    const results = await Promise.all(jobs);
    for (const res of results) {
      expect(res.code, res.err).toBe(0);
      expect(res.out).toMatch(/^app(-[0-9a-f]{8})?$/);
    }

    const slugsA = new Set(results.filter((r) => r.cwd === repoA).map((r) => r.out));
    const slugsB = new Set(results.filter((r) => r.cwd === repoB).map((r) => r.out));
    expect(slugsA.size).toBe(1);
    expect(slugsB.size).toBe(1);
    const [sA] = [...slugsA];
    const [sB] = [...slugsB];
    expect(sA).not.toBe(sB);
    expect([sA, sB].sort()).toEqual(['app', expect.stringMatching(/^app-[0-9a-f]{8}$/)]);

    // Every bucket has matching .repo-identity and zero leftover temp or lock artifacts.
    for (const [slug, repo] of [[sA, repoA], [sB, repoB]] as const) {
      const bucket = path.join(isoState, 'projects', slug);
      expect(fs.readFileSync(path.join(bucket, '.repo-identity'), 'utf8').trim()).toBe(`git:${path.join(repo, '.git')}`);
      const leftovers = fs.readdirSync(bucket).filter((f) => f.startsWith('.repo-identity.'));
      expect(leftovers).toEqual([]);
    }
  });

  test('safe legacy ownership: ambiguous non-empty legacy bucket is never claimed by startup order and stays intact', async () => {
    const { slugFromEnvironment } = await import('../lib/bin-context');
    const repoA = makeGitRepo('ambig/one/app');
    const repoB = makeGitRepo('ambig/two/app');

    // Ambiguous pre-v3 bucket with user data, no .repo-identity, no ownership evidence.
    const legacyBucket = path.join(isoState, 'projects', 'app');
    fs.mkdirSync(legacyBucket, { recursive: true });
    fs.writeFileSync(path.join(legacyBucket, 'learnings.jsonl'), '{"key":"legacy-secret","insight":"ambiguous history"}\n');

    const sA = bashSlugIn(repoA).slug;
    const sB = slugFromEnvironment(isoState, repoB);
    expect(sA).toMatch(/^app-[0-9a-f]{8}$/);
    expect(sB).toMatch(/^app-[0-9a-f]{8}$/);
    expect(sA).not.toBe(sB);

    // Ambiguous legacy bucket was NOT claimed and its data stays untouched.
    expect(fs.existsSync(path.join(legacyBucket, '.repo-identity'))).toBe(false);
    expect(fs.readFileSync(path.join(legacyBucket, 'learnings.jsonl'), 'utf8')).toContain('ambiguous history');

    // Competing v2 caches also refuse to claim the shared legacy bucket.
    const compState = path.join(isoTmp, 'competing-v2');
    fs.mkdirSync(path.join(compState, 'slug-cache'), { recursive: true });
    fs.mkdirSync(path.join(compState, 'projects', 'app'), { recursive: true });
    fs.writeFileSync(path.join(compState, 'projects', 'app', 'learnings.jsonl'), '{"key":"both-wrote"}\n');
    fs.writeFileSync(path.join(compState, 'slug-cache', path.join(repoA, '.git').replace(/\//g, '_')), 'v2:app');
    fs.writeFileSync(path.join(compState, 'slug-cache', path.join(repoB, '.git').replace(/\//g, '_')), 'v2:app');
    const cA = slugFromEnvironment(compState, repoA);
    const cB = slugFromEnvironment(compState, repoB);
    expect(cA).toMatch(/^app-[0-9a-f]{8}$/);
    expect(cB).toMatch(/^app-[0-9a-f]{8}$/);
    expect(cA).not.toBe(cB);
    expect(fs.existsSync(path.join(compState, 'projects', 'app', '.repo-identity'))).toBe(false);
  });

  test('worktree with private sentinels: foreign live bucket never enters .former-slugs or startup advice, and foreign --adopt-legacy --from / .repo-identity copy are refused', () => {
    // Repo A owns projects/app with a private sentinel file.
    const repoA = makeGitRepo('wt-guard/a/app');
    expect(bashSlugIn(repoA).slug).toBe('app');
    fs.writeFileSync(path.join(isoState, 'projects', 'app', 'learnings.jsonl'), '{"key":"private-sentinel","insight":"REPO_A_PRIVATE_SENTINEL"}\n');

    // Repo B (unrelated) with an initial commit and a linked worktree.
    const repoB = makeGitRepo('wt-guard/b/app');
    expect(spawnSync('git', ['-C', repoB, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);
    const wtB = path.join(isoTmp, 'wt-guard', 'b-wt');
    expect(spawnSync('git', ['-C', repoB, 'worktree', 'add', '-q', '-b', 'feat', wtB], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);

    // Resolve Repo B's main checkout (disambiguated to app-<8hex>), then plant a stale
    // pre-#2767 pwd-keyed v2 cache entry on wtB pointing at Repo A's live bucket ("app").
    const slugB = bashSlugIn(repoB).slug;
    expect(slugB).toMatch(/^app-[0-9a-f]{8}$/);
    fs.writeFileSync(path.join(isoState, 'slug-cache', wtB.replace(/\//g, '_')), 'v2:app');

    // Resolving from wtB must stay on slugB and NEVER record "app" in .former-slugs.
    expect(bashSlugIn(wtB).slug).toBe(slugB);
    const former = bashSlugIn(wtB, ['--get', 'FORMER_SLUGS']);
    expect(former.status).toBe(0);
    expect(former.stdout.trim()).toBe('');
    const formerFile = path.join(isoState, 'projects', slugB, '.former-slugs');
    expect(fs.existsSync(formerFile)).toBe(false);

    // Even if someone manually injected "app" into .former-slugs, --get FORMER_SLUGS and
    // gstack-skill-start startup advice must filter out the foreign-owned bucket.
    fs.writeFileSync(formerFile, 'app\n');
    expect(bashSlugIn(wtB, ['--get', 'FORMER_SLUGS']).stdout.trim()).toBe('');
    const startRes = spawnSync('bash', [SKILL_START], { cwd: wtB, env: isoEnv(), encoding: 'utf8', timeout: 30_000 });
    expect(startRes.status, startRes.stderr).toBe(0);
    expect(startRes.stdout).not.toContain('--adopt-legacy --from app');
    expect(startRes.stdout).not.toContain('REPO_A_PRIVATE_SENTINEL');

    // Whole-bucket --adopt-legacy --from <foreign> is refused with non-zero exit and copies nothing.
    const adoptForeign = bashSlugIn(wtB, ['--adopt-legacy', '--from', 'app']);
    expect(adoptForeign.status).toBe(1);
    expect(adoptForeign.stderr).toContain('foreign identity');
    expect(fs.existsSync(path.join(isoState, 'projects', slugB, 'learnings.jsonl'))).toBe(false);

    // Adopting an unowned former bucket merges user files while NEVER copying .repo-identity.
    const ownFormer = path.join(isoState, 'projects', 'legacy-own-wt');
    fs.mkdirSync(ownFormer, { recursive: true });
    fs.writeFileSync(path.join(ownFormer, 'timeline.jsonl'), '{"event":"from-wt"}\n');
    // Unparseable/stale marker-named temp file must also never copy over.
    fs.writeFileSync(path.join(ownFormer, '.repo-identity.stale'), 'bogus\n');
    const adoptOwn = bashSlugIn(wtB, ['--adopt-legacy', '--from', 'legacy-own-wt']);
    expect(adoptOwn.status, adoptOwn.stderr).toBe(0);
    expect(fs.existsSync(path.join(isoState, 'projects', slugB, 'timeline.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(isoState, 'projects', slugB, '.repo-identity.stale'))).toBe(false);
    expect(fs.readFileSync(path.join(isoState, 'projects', slugB, '.repo-identity'), 'utf8').trim()).toBe(`git:${path.join(repoB, '.git')}`);
  });

  test('readVersionedSlugCache and gstack-git-fast.sh fail closed on foreign-owned buckets and hit on verified v3 state', async () => {
    const { readVersionedSlugCache } = await import('../lib/bin-context');
    const repoA = makeGitRepo('fast/one/app');
    const repoB = makeGitRepo('fast/two/app');
    expect(bashSlugIn(repoA).slug).toBe('app');

    // Plant a stale v2 cache on repoB pointing at repoA's owned bucket "app".
    fs.writeFileSync(path.join(isoState, 'slug-cache', path.join(repoB, '.git').replace(/\//g, '_')), 'v2:app');

    // Hook reader fails closed (undefined), never returning repoA's bucket for repoB.
    expect(readVersionedSlugCache(isoState, repoB)).toBeUndefined();

    // gstack_fast_cached_slug also defers (empty _gg_slug) for repoB, while hitting for verified repoA.
    const probeFast = (cwd: string) =>
      spawnSync(
        'bash',
        [
          '-c',
          `. ${JSON.stringify(GIT_FAST)}; gstack_fast_git_discover; gstack_fast_cached_slug ${JSON.stringify(isoState)} "$_gg_common" "$_gg_root"; printf '%s' "$_gg_slug"`,
        ],
        { cwd, env: isoEnv(), encoding: 'utf8', timeout: 15_000 },
      );
    expect(probeFast(repoA).stdout).toBe('app');
    expect(probeFast(repoB).stdout).toBe('');
  });

  test('stale removed-worktree v2 entries and sibling clones of the same remote never trigger spurious relocation', async () => {
    const { slugFromEnvironment } = await import('../lib/bin-context');
    const url = 'https://example.com/acme/keep-bucket.git';
    const clone1 = makeGitRepo('same-rem/clone1/keep-bucket', url);
    const clone2 = makeGitRepo('same-rem/clone2/keep-bucket', url);

    // Pre-upgrade v2 state: bucket has pregate.json & learnings, plus a stale removed worktree cache entry.
    const cacheDir = path.join(isoState, 'slug-cache');
    const bucket = path.join(isoState, 'projects', 'acme-keep-bucket');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(bucket, { recursive: true });
    fs.writeFileSync(path.join(bucket, 'pregate.json'), '{"lanes":[]}\n');
    fs.writeFileSync(path.join(bucket, 'learnings.jsonl'), '{"keep":true}\n');
    fs.writeFileSync(path.join(cacheDir, path.join(clone1, '.git').replace(/\//g, '_')), 'v2:acme-keep-bucket');
    fs.writeFileSync(path.join(cacheDir, path.join(clone2, '.git').replace(/\//g, '_')), 'v2:acme-keep-bucket');
    fs.writeFileSync(path.join(cacheDir, '_nonexistent_deleted_worktree_keep-bucket_.git'), 'v2:acme-keep-bucket');

    // Both clones claim acme-keep-bucket without relocating to acme-keep-bucket-<8hex>, in both Bash and TS.
    expect(bashSlugIn(clone1).slug).toBe('acme-keep-bucket');
    expect(slugFromEnvironment(isoState, clone1)).toBe('acme-keep-bucket');
    expect(bashSlugIn(clone2).slug).toBe('acme-keep-bucket');
    expect(slugFromEnvironment(isoState, clone2)).toBe('acme-keep-bucket');
    expect(fs.readFileSync(path.join(bucket, '.repo-identity'), 'utf8').trim()).toBe('remote:example.com/acme/keep-bucket');
    expect(fs.readFileSync(path.join(bucket, 'pregate.json'), 'utf8')).toContain('"lanes"');
  });

  test('reused checkout path with changed origin invalidates warm v3/fast caches, and warm v3 hit spawns zero git processes', async () => {
    const { slugFromEnvironment, readVersionedSlugCache } = await import('../lib/bin-context');
    const work = makeGitRepo('reuse/work', 'https://example.com/org-a/widget.git');
    expect(bashSlugIn(work).slug).toBe('org-a-widget');
    expect(slugFromEnvironment(isoState, work)).toBe('org-a-widget');

    // Warm hit with a poisoned git binary on PATH must spawn ZERO git processes.
    const poisonBin = path.join(path.dirname(isoState), 'poison-git-bin');
    fs.mkdirSync(poisonBin, { recursive: true });
    fs.writeFileSync(path.join(poisonBin, 'git'), '#!/bin/sh\necho "UNEXPECTED_GIT_SPAWN" >&2\nexit 99\n', { mode: 0o755 });
    const warmBash = spawnSync('bash', [GSTACK_SLUG], {
      cwd: work,
      env: { ...isoEnv(), PATH: `${poisonBin}:${process.env.PATH ?? '/usr/bin:/bin'}` },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(warmBash.status, warmBash.stderr).toBe(0);
    expect(warmBash.stdout).toContain('SLUG=org-a-widget');
    expect(warmBash.stderr).not.toContain('UNEXPECTED_GIT_SPAWN');

    // Now wipe and re-clone the exact same path to a DIFFERENT repository (org-b/widget).
    fs.rmSync(work, { recursive: true, force: true });
    makeGitRepo('reuse/work', 'https://example.com/org-b/widget.git');

    // Hook reader and fast-path helper must NOT return org-a-widget for the replaced checkout.
    expect(readVersionedSlugCache(isoState, work)).toBeUndefined();
    const fastProbe = spawnSync(
      'bash',
      [
        '-c',
        `. ${JSON.stringify(GIT_FAST)}; gstack_fast_git_discover; gstack_fast_cached_slug ${JSON.stringify(isoState)} "$_gg_common" "$_gg_root"; printf '%s' "$_gg_slug"`,
      ],
      { cwd: work, env: isoEnv(), encoding: 'utf8', timeout: 15_000 },
    );
    expect(fastProbe.stdout).toBe('');

    // Full resolvers (Bash & TS) must move to org-b-widget and never enter org-a-widget.
    expect(bashSlugIn(work).slug).toBe('org-b-widget');
    expect(slugFromEnvironment(isoState, work)).toBe('org-b-widget');
    expect(fs.readFileSync(path.join(isoState, 'projects', 'org-a-widget', '.repo-identity'), 'utf8').trim()).toBe('remote:example.com/org-a/widget');
    expect(fs.readFileSync(path.join(isoState, 'projects', 'org-b-widget', '.repo-identity'), 'utf8').trim()).toBe('remote:example.com/org-b/widget');
  });

  test('underscore-ambiguous v2 paths (/a_b/c/app vs /a/b_c/app) detect competition via bounded backtracking', async () => {
    const { slugFromEnvironment } = await import('../lib/bin-context');
    const repo1 = makeGitRepo('ucol/a_b/c/app');
    const repo2 = makeGitRepo('ucol/a/b_c/app');

    // Both paths encode to the exact same legacy v2 cache filename!
    const v2Key1 = path.join(repo1, '.git').replace(/\//g, '_');
    const v2Key2 = path.join(repo2, '.git').replace(/\//g, '_');
    expect(v2Key1).toBe(v2Key2);

    const cacheDir = path.join(isoState, 'slug-cache');
    const legacyBucket = path.join(isoState, 'projects', 'app');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(legacyBucket, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, v2Key1), 'v2:app');
    fs.writeFileSync(path.join(legacyBucket, 'learnings.jsonl'), '{"legacy":true}\n');

    // Neither repo may silently claim the contested unowned legacy bucket.
    const s1Bash = bashSlugIn(repo1).slug;
    const s1Ts = slugFromEnvironment(isoState, repo1);
    expect(s1Bash).toMatch(/^app-[0-9a-f]{8}$/);
    expect(s1Ts).toBe(s1Bash);
    const s2Bash = bashSlugIn(repo2).slug;
    const s2Ts = slugFromEnvironment(isoState, repo2);
    expect(s2Bash).toMatch(/^app-[0-9a-f]{8}$/);
    expect(s2Ts).toBe(s2Bash);
    expect(s1Bash).not.toBe(s2Bash);
    expect(fs.existsSync(path.join(legacyBucket, '.repo-identity'))).toBe(false);
  });

  test('invalid GSTACK_PROJECT_SLUG=".." still enforces ownership isolation, and unseeded unowned bucket records CONTESTED_LEGACY and blocks --adopt-legacy --from', async () => {
    const { slugFromEnvironment } = await import('../lib/bin-context');
    const repoA = makeGitRepo('envpin/a/app');
    const repoB = makeGitRepo('envpin/b/app');
    expect(bashSlugIn(repoA).slug).toBe('app');

    // With GSTACK_PROJECT_SLUG="..", repoB must NOT bypass ownership checks into repoA's "app" bucket.
    const rPin = spawnSync('bash', [GSTACK_SLUG], {
      cwd: repoB,
      env: isoEnv({ GSTACK_PROJECT_SLUG: '..' }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(rPin.status, rPin.stderr).toBe(0);
    const slugB = rPin.stdout.match(/^SLUG=(.+)$/m)?.[1] ?? '';
    expect(slugB).toMatch(/^app-[0-9a-f]{8}$/);

    // Unowned non-empty bucket with NO v2 seed sets CONTESTED_LEGACY (v3 legacy: line) for both repos
    // and refuses whole-bucket --adopt-legacy --from once another repo also contests it.
    const subState = path.join(path.dirname(isoState), 'contested-no-seed');
    fs.mkdirSync(path.join(subState, 'projects', 'sharedbox'), { recursive: true });
    fs.writeFileSync(path.join(subState, 'projects', 'sharedbox', 'learnings.jsonl'), '{"who":"unknown"}\n');
    const c1 = makeGitRepo('contested/one/sharedbox');
    const c2 = makeGitRepo('contested/two/sharedbox');
    const s1 = slugFromEnvironment(subState, c1);
    const r1 = spawnSync('bash', [GSTACK_SLUG], { cwd: c1, env: isoEnv({ GSTACK_HOME: subState }), encoding: 'utf8', timeout: 30_000 });
    expect(r1.status, r1.stderr).toBe(0);
    expect(r1.stdout.match(/^SLUG=(.+)$/m)?.[1]).toBe(s1);
    expect(s1).toMatch(/^sharedbox-[0-9a-f]{8}$/);
    const v3Dir = path.join(subState, 'slug-cache', 'v3');
    const v3Text = fs.readdirSync(v3Dir).map(f => fs.readFileSync(path.join(v3Dir, f), 'utf8')).join('\n');
    expect(v3Text).toContain('legacy:sharedbox');

    // Second repo resolves to its own isolated slug; attempting --adopt-legacy --from sharedbox is refused
    // because c1's v3 entry records legacy:sharedbox.
    const r2 = spawnSync('bash', [GSTACK_SLUG], { cwd: c2, env: isoEnv({ GSTACK_HOME: subState }), encoding: 'utf8', timeout: 30_000 });
    expect(r2.status, r2.stderr).toBe(0);
    const adoptContested = spawnSync('bash', [GSTACK_SLUG, '--adopt-legacy', '--from', 'sharedbox'], {
      cwd: c2,
      env: isoEnv({ GSTACK_HOME: subState }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(adoptContested.status).toBe(1);
    expect(adoptContested.stderr).toContain('foreign identity');
  });

  test('local -> remote A -> remote B replacement isolates B while keeping local -> remote A sticky', async () => {
    const { slugFromEnvironment } = await import('../lib/bin-context');
    const repo = makeGitRepo('l2r/app');
    expect(bashSlugIn(repo).slug).toBe('app');
    expect(slugFromEnvironment(isoState, repo)).toBe('app');

    // First remote adoption stays sticky (#2212) and records rem: in v3.
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://example.com/org-a/app.git'], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);
    expect(bashSlugIn(repo).slug).toBe('app');
    expect(slugFromEnvironment(isoState, repo)).toBe('app');

    // Switching origin to a DIFFERENT remote B invalidates sticky inheritance and isolates B.
    expect(spawnSync('git', ['-C', repo, 'remote', 'set-url', 'origin', 'https://example.com/org-b/app.git'], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);
    expect(bashSlugIn(repo).slug).toBe('org-b-app');
    expect(slugFromEnvironment(isoState, repo)).toBe('org-b-app');
  });

  test('multi-URL origin uses Git first-URL semantics, relative remotes stay distinct, and config.worktree/[include] hit warm in readVersionedSlugCache', async () => {
    const { slugFromEnvironment, readVersionedSlugCache } = await import('../lib/bin-context');

    // 1. Multi-URL origin: changing primary URL while keeping mirror invalidates warm cache.
    const multi = makeGitRepo('multi-url/work', 'https://example.com/org-a/repo.git');
    expect(spawnSync('git', ['-C', multi, 'remote', 'set-url', '--add', 'origin', 'https://example.com/mirror/repo.git'], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);
    expect(bashSlugIn(multi).slug).toBe('org-a-repo');
    expect(readVersionedSlugCache(isoState, multi)).toBe('org-a-repo');
    // Replace first URL only (keeping second mirror URL unchanged) -> must invalidate & move to org-b-repo.
    const cfgPath = path.join(multi, '.git', 'config');
    fs.writeFileSync(cfgPath, fs.readFileSync(cfgPath, 'utf8').replace('https://example.com/org-a/repo.git', 'https://example.com/org-b/repo.git'));
    expect(readVersionedSlugCache(isoState, multi)).toBeUndefined();
    expect(bashSlugIn(multi).slug).toBe('org-b-repo');
    expect(slugFromEnvironment(isoState, multi)).toBe('org-b-repo');

    // 2. config.worktree / [include] repository still hits warm in readVersionedSlugCache and invalidates on edit.
    const sparse = makeGitRepo('sparse-cfg/work', 'https://example.com/org-s/sparse.git');
    fs.writeFileSync(path.join(sparse, '.git', 'config.worktree'), '[core]\n\tsparseCheckout = true\n');
    expect(bashSlugIn(sparse).slug).toBe('org-s-sparse');
    expect(readVersionedSlugCache(isoState, sparse)).toBe('org-s-sparse');
    fs.writeFileSync(path.join(sparse, '.git', 'config.worktree'), '[core]\n\tsparseCheckout = false\n');
    expect(readVersionedSlugCache(isoState, sparse)).toBeUndefined();

    // 3. Relative remotes under different parents (../mirror/widget.git) resolve to distinct identities and compete.
    const p1 = path.join(path.dirname(isoState), 'rel-one');
    const p2 = path.join(path.dirname(isoState), 'rel-two');
    fs.mkdirSync(path.join(p1, 'mirror', 'widget.git'), { recursive: true });
    fs.mkdirSync(path.join(p2, 'mirror', 'widget.git'), { recursive: true });
    const r1 = makeGitRepo('rel-one-repo/app', '../mirror/widget.git');
    const r2 = makeGitRepo('rel-two-repo/app', '../mirror/widget.git');
    const sub = path.join(path.dirname(isoState), 'rel-state');
    fs.mkdirSync(path.join(sub, 'slug-cache'), { recursive: true });
    fs.mkdirSync(path.join(sub, 'projects', 'mirror-widget'), { recursive: true });
    fs.writeFileSync(path.join(sub, 'projects', 'mirror-widget', 'learnings.jsonl'), '{"legacy":true}\n');
    fs.writeFileSync(path.join(sub, 'slug-cache', path.join(r1, '.git').replace(/\//g, '_')), 'v2:mirror-widget');
    fs.writeFileSync(path.join(sub, 'slug-cache', path.join(r2, '.git').replace(/\//g, '_')), 'v2:mirror-widget');
    const s1 = slugFromEnvironment(sub, r1);
    const s2 = slugFromEnvironment(sub, r2);
    expect(s1).toMatch(/^mirror-widget-[0-9a-f]{8}$/);
    expect(s2).toMatch(/^mirror-widget-[0-9a-f]{8}$/);
    expect(s1).not.toBe(s2);
  });

  test('[include] relative and ~/ paths compute identical Bash/TS cfg fingerprints and invalidate warm cache on edit', async () => {
    const { slugFromEnvironment, readVersionedSlugCache } = await import('../lib/bin-context');
    const { originConfigFingerprint } = await import('../lib/remote-identity');

    const fakeHome = path.join(path.dirname(isoState), 'inc-home');
    const incState = path.join(path.dirname(isoState), 'inc-state');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(incState, { recursive: true });

    const homeInc = path.join(fakeHome, '.gitinc-origin');
    fs.writeFileSync(homeInc, '[remote "origin"]\n\turl = https://host-a.example.com/acme/alpha.git\n');

    const repo = makeGitRepo('inc-repo/work');
    expect(spawnSync('git', ['-C', repo, 'config', '--local', 'include.path', '~/.gitinc-origin'], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);

    const prevHome = process.env.HOME;
    try {
      process.env.HOME = fakeHome;
      const bashRes = spawnSync('bash', [GSTACK_SLUG], {
        cwd: repo,
        env: isoEnv({ HOME: fakeHome, GSTACK_HOME: incState }),
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(bashRes.status, bashRes.stderr).toBe(0);
      expect(bashRes.stdout.match(/^SLUG=(.+)$/m)?.[1]).toBe('acme-alpha');

      // Bash and TS complex fingerprints must match byte for byte (including ~/ expansion).
      const tsFp = originConfigFingerprint(path.join(repo, '.git'));
      expect(tsFp).toMatch(/^c[0-9a-f]{15}$/);
      const v3Files = fs.readdirSync(path.join(incState, 'slug-cache', 'v3'));
      const v3Joined = v3Files.map(f => fs.readFileSync(path.join(incState, 'slug-cache', 'v3', f), 'utf8')).join('\n');
      expect(v3Joined).toContain(`cfg:${tsFp}`);

      // Warm hit in TS hot-path reader.
      expect(readVersionedSlugCache(incState, repo)).toBe('acme-alpha');

      // Editing the included file must invalidate the warm cache and pick up the new origin.
      fs.writeFileSync(homeInc, '[remote "origin"]\n\turl = https://host-a.example.com/acme/beta.git\n');
      expect(readVersionedSlugCache(incState, repo)).toBeUndefined();
      expect(slugFromEnvironment(incState, repo)).toBe('acme-beta');
      const bashAfter = spawnSync('bash', [GSTACK_SLUG], {
        cwd: repo,
        env: isoEnv({ HOME: fakeHome, GSTACK_HOME: incState }),
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(bashAfter.status, bashAfter.stderr).toBe(0);
      expect(bashAfter.stdout.match(/^SLUG=(.+)$/m)?.[1]).toBe('acme-beta');

      // Relative [include] path (resolved relative to .git/) also agrees between Bash and TS.
      const relRepo = makeGitRepo('inc-rel/work');
      fs.writeFileSync(path.join(relRepo, '.git', 'rel.inc'), '[remote "origin"]\n\turl = https://host-a.example.com/acme/rel.git\n');
      expect(spawnSync('git', ['-C', relRepo, 'config', '--local', 'include.path', 'rel.inc'], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);
      const bashRel = spawnSync('bash', [GSTACK_SLUG], {
        cwd: relRepo,
        env: isoEnv({ HOME: fakeHome, GSTACK_HOME: incState }),
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(bashRel.status, bashRel.stderr).toBe(0);
      expect(bashRel.stdout.match(/^SLUG=(.+)$/m)?.[1]).toBe('acme-rel');
      expect(readVersionedSlugCache(incState, relRepo)).toBe('acme-rel');
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  test('replacing a linked worktree with an unrelated local repo at the same path rejects stale cfg:none warm cache', async () => {
    const { slugFromEnvironment, readVersionedSlugCache } = await import('../lib/bin-context');
    const wtState = path.join(path.dirname(isoState), 'wt-replace-state');
    fs.mkdirSync(wtState, { recursive: true });

    const mainRepo = makeGitRepo('wt-replace/main-proj');
    expect(spawnSync('git', ['-C', mainRepo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'init'], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);
    const wtPath = path.join(path.dirname(mainRepo), 'reused-slot');
    expect(spawnSync('git', ['-C', mainRepo, 'worktree', 'add', '-b', 'wt-branch', wtPath], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);

    // Populate main checkout slug first, then populate linked worktree v3 + v2 caches (cfg:none, id:git:<main>/.git).
    const rSeed = spawnSync('bash', [GSTACK_SLUG], { cwd: mainRepo, env: isoEnv({ GSTACK_HOME: wtState }), encoding: 'utf8', timeout: 30_000 });
    expect(rSeed.status, rSeed.stderr).toBe(0);
    expect(rSeed.stdout.match(/^SLUG=(.+)$/m)?.[1]).toBe('main-proj');
    const rMain = spawnSync('bash', [GSTACK_SLUG], { cwd: wtPath, env: isoEnv({ GSTACK_HOME: wtState }), encoding: 'utf8', timeout: 30_000 });
    expect(rMain.status, rMain.stderr).toBe(0);
    expect(rMain.stdout.match(/^SLUG=(.+)$/m)?.[1]).toBe('main-proj');

    // Remove the linked worktree and create a brand-new unrelated local repo at the exact same path.
    fs.rmSync(wtPath, { recursive: true, force: true });
    expect(spawnSync('git', ['-C', mainRepo, 'worktree', 'prune'], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);
    fs.mkdirSync(wtPath, { recursive: true });
    expect(spawnSync('git', ['init', '-q', '-b', 'main', wtPath], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);

    // Hot-path cache must miss (never return main-proj); TS and Bash must both assign reused-slot with its own git: identity.
    expect(readVersionedSlugCache(wtState, wtPath)).toBeUndefined();
    expect(slugFromEnvironment(wtState, wtPath)).toBe('reused-slot');
    const rNew = spawnSync('bash', [GSTACK_SLUG], { cwd: wtPath, env: isoEnv({ GSTACK_HOME: wtState }), encoding: 'utf8', timeout: 30_000 });
    expect(rNew.status, rNew.stderr).toBe(0);
    expect(rNew.stdout.match(/^SLUG=(.+)$/m)?.[1]).toBe('reused-slot');
    expect(fs.readFileSync(path.join(wtState, 'projects', 'reused-slot', '.repo-identity'), 'utf8').trim()).toBe(`git:${path.join(fs.realpathSync(wtPath), '.git')}`);
  });

  test('local folder -> remote A -> remote B with same base name binds remote A and isolates remote B in Bash and TS', async () => {
    const { slugFromEnvironment } = await import('../lib/bin-context');
    const swapState = path.join(path.dirname(isoState), 'same-base-swap');
    fs.mkdirSync(swapState, { recursive: true });

    const repo = makeGitRepo('same-base/org-widget');
    const r0 = spawnSync('bash', [GSTACK_SLUG], { cwd: repo, env: isoEnv({ GSTACK_HOME: swapState }), encoding: 'utf8', timeout: 30_000 });
    expect(r0.status, r0.stderr).toBe(0);
    expect(r0.stdout.match(/^SLUG=(.+)$/m)?.[1]).toBe('org-widget');

    // Adopt remote A (host-a org/widget): stays org-widget and binds .repo-identity to remote:host-a.example.com/org/widget.
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://host-a.example.com/org/widget.git'], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);
    expect(slugFromEnvironment(swapState, repo)).toBe('org-widget');
    expect(fs.readFileSync(path.join(swapState, 'projects', 'org-widget', '.repo-identity'), 'utf8').trim()).toBe('remote:host-a.example.com/org/widget');

    // Swap origin to remote B (host-b org/widget, same derived base name org-widget): MUST isolate to org-widget-<8hex>.
    expect(spawnSync('git', ['-C', repo, 'remote', 'set-url', 'origin', 'https://host-b.example.com/org/widget.git'], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);
    const tsSlugB = slugFromEnvironment(swapState, repo);
    expect(tsSlugB).toMatch(/^org-widget-[0-9a-f]{8}$/);
    const rB = spawnSync('bash', [GSTACK_SLUG], { cwd: repo, env: isoEnv({ GSTACK_HOME: swapState }), encoding: 'utf8', timeout: 30_000 });
    expect(rB.status, rB.stderr).toBe(0);
    expect(rB.stdout.match(/^SLUG=(.+)$/m)?.[1]).toBe(tsSlugB);
  });

  test('readVersionedSlugCache returns undefined for an unowned v2 bucket whose checkpoints belong to another remote', async () => {
    const { slugFromEnvironment, readVersionedSlugCache } = await import('../lib/bin-context');
    const cpState = path.join(path.dirname(isoState), 'v2-foreign-cp');
    fs.mkdirSync(path.join(cpState, 'slug-cache'), { recursive: true });
    fs.mkdirSync(path.join(cpState, 'projects', 'me-app', 'checkpoints'), { recursive: true });
    fs.writeFileSync(
      path.join(cpState, 'projects', 'me-app', 'checkpoints', '20261212-000000-prev.md'),
      '---\nbranch: main\nremote: gitlab.com/me/app\nroot: /other/me-app\n---\n# foreign\n',
    );

    const ghRepo = makeGitRepo('cp-conflict/gh-app', 'https://github.com/me/app.git');
    const v2Key = path.join(fs.realpathSync(ghRepo), '.git').replace(/\//g, '_');
    fs.writeFileSync(path.join(cpState, 'slug-cache', v2Key), 'v2:me-app');

    // Cache reader must fail closed instead of returning me-app while the full resolver isolates to me-app-<8hex>.
    expect(readVersionedSlugCache(cpState, ghRepo)).toBeUndefined();
    const resolved = slugFromEnvironment(cpState, ghRepo);
    expect(resolved).toMatch(/^me-app-[0-9a-f]{8}$/);
  });

  test('url.*.insteadOf does not rewrite .repo-identity or break warm cache parity in Bash and TS', async () => {
    const { slugFromEnvironment, readVersionedSlugCache } = await import('../lib/bin-context');
    const ioState = path.join(path.dirname(isoState), 'insteadof-state');
    const ioHome = path.join(path.dirname(isoState), 'insteadof-home');
    fs.mkdirSync(ioState, { recursive: true });
    fs.mkdirSync(ioHome, { recursive: true });
    const globalCfg = path.join(ioHome, 'gitconfig');
    fs.writeFileSync(
      globalCfg,
      '[url "https://mirror.example.invalid/"]\n\tinsteadOf = https://github.com/\n',
    );

    const repo = makeGitRepo('insteadof/acme-app', 'https://github.com/acme/app.git');
    // Also add a second URL to confirm first-URL semantics match git fetch/readGitConfigOrigin.
    expect(
      spawnSync('git', ['-C', repo, 'config', '--add', 'remote.origin.url', 'https://github.com/acme/backup-push.git'], {
        encoding: 'utf8',
        timeout: 15_000,
      }).status,
    ).toBe(0);

    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    const prevNoSys = process.env.GIT_CONFIG_NOSYSTEM;
    process.env.GIT_CONFIG_GLOBAL = globalCfg;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    try {
      const envWithCfg = isoEnv({
        GSTACK_HOME: ioState,
        GIT_CONFIG_GLOBAL: globalCfg,
        GIT_CONFIG_NOSYSTEM: '1',
      });
      const rBash = spawnSync('bash', [GSTACK_SLUG], { cwd: repo, env: envWithCfg, encoding: 'utf8', timeout: 30_000 });
      expect(rBash.status, rBash.stderr).toBe(0);
      expect(rBash.stdout.match(/^SLUG=(.+)$/m)?.[1]).toBe('acme-app');
      expect(fs.readFileSync(path.join(ioState, 'projects', 'acme-app', '.repo-identity'), 'utf8').trim()).toBe(
        'remote:github.com/acme/app',
      );

      // Warm cache hits in both TS (readVersionedSlugCache) and Bash (poisoned git on PATH) with zero git spawns.
      expect(readVersionedSlugCache(ioState, repo)).toBe('acme-app');
      expect(slugFromEnvironment(ioState, repo)).toBe('acme-app');
      const poisonBin = path.join(path.dirname(isoState), 'insteadof-poison-git');
      fs.mkdirSync(poisonBin, { recursive: true });
      fs.writeFileSync(path.join(poisonBin, 'git'), '#!/bin/sh\necho "UNEXPECTED_GIT_SPAWN" >&2\nexit 99\n', { mode: 0o755 });
      const warmBash = spawnSync('bash', [GSTACK_SLUG], {
        cwd: repo,
        env: { ...envWithCfg, PATH: `${poisonBin}:${process.env.PATH ?? '/usr/bin:/bin'}` },
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(warmBash.status, warmBash.stderr).toBe(0);
      expect(warmBash.stdout).toContain('SLUG=acme-app');
      expect(warmBash.stderr).not.toContain('UNEXPECTED_GIT_SPAWN');

      // Fresh TS state root resolves identically without rewriting via insteadOf.
      const ioStateTs = path.join(path.dirname(isoState), 'insteadof-state-ts');
      fs.mkdirSync(ioStateTs, { recursive: true });
      expect(slugFromEnvironment(ioStateTs, repo)).toBe('acme-app');
      expect(fs.readFileSync(path.join(ioStateTs, 'projects', 'acme-app', '.repo-identity'), 'utf8').trim()).toBe(
        'remote:github.com/acme/app',
      );
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
      if (prevNoSys === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
      else process.env.GIT_CONFIG_NOSYSTEM = prevNoSys;
    }
  });

  test('cold cache miss reuses a unique synced remote: bucket before claiming an empty base, and stays safe when ambiguous', async () => {
    const { slugFromEnvironment } = await import('../lib/bin-context');
    const repo = makeGitRepo('synced-reuse/org-app', 'https://github.com/org/app.git');

    // Machine B has ONLY the synced disambiguated bucket (no slug-cache and no projects/org-app).
    const bashState = path.join(path.dirname(isoState), 'synced-reuse-bash');
    const tsState = path.join(path.dirname(isoState), 'synced-reuse-ts');
    for (const st of [bashState, tsState]) {
      const syncedBucket = path.join(st, 'projects', 'org-app-12345678');
      fs.mkdirSync(syncedBucket, { recursive: true });
      fs.writeFileSync(path.join(syncedBucket, '.repo-identity'), 'remote:github.com/org/app\n');
      fs.writeFileSync(path.join(syncedBucket, 'learnings.jsonl'), '{"synced":true}\n');
    }

    const rBash = spawnSync('bash', [GSTACK_SLUG], {
      cwd: repo,
      env: isoEnv({ GSTACK_HOME: bashState }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(rBash.status, rBash.stderr).toBe(0);
    expect(rBash.stdout.match(/^SLUG=(.+)$/m)?.[1]).toBe('org-app-12345678');
    expect(fs.existsSync(path.join(bashState, 'projects', 'org-app'))).toBe(false);

    expect(slugFromEnvironment(tsState, repo)).toBe('org-app-12345678');
    expect(fs.existsSync(path.join(tsState, 'projects', 'org-app'))).toBe(false);

    // Ambiguous case: two different synced buckets carry the same remote: identity -> do not guess between them.
    const ambBash = path.join(path.dirname(isoState), 'synced-ambig-bash');
    const ambTs = path.join(path.dirname(isoState), 'synced-ambig-ts');
    for (const st of [ambBash, ambTs]) {
      for (const b of ['org-app-11111111', 'org-app-22222222']) {
        fs.mkdirSync(path.join(st, 'projects', b), { recursive: true });
        fs.writeFileSync(path.join(st, 'projects', b, '.repo-identity'), 'remote:github.com/org/app\n');
      }
    }
    const rAmb = spawnSync('bash', [GSTACK_SLUG], {
      cwd: repo,
      env: isoEnv({ GSTACK_HOME: ambBash }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(rAmb.status, rAmb.stderr).toBe(0);
    expect(rAmb.stdout.match(/^SLUG=(.+)$/m)?.[1]).toBe('org-app');
    expect(slugFromEnvironment(ambTs, repo)).toBe('org-app');
  });

  test('includeIf onbranch: declines stale warm cache when switching branches in Bash and TS', async () => {
    const { slugFromEnvironment, readVersionedSlugCache } = await import('../lib/bin-context');
    const brState = path.join(path.dirname(isoState), 'onbranch-state');
    fs.mkdirSync(brState, { recursive: true });

    const repo = makeGitRepo('onbranch/repo');
    expect(
      spawnSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'init'], {
        encoding: 'utf8',
        timeout: 15_000,
      }).status,
    ).toBe(0);
    fs.writeFileSync(
      path.join(repo, '.git', 'branch-main.gitconfig'),
      '[remote "origin"]\n\turl = https://github.com/acme/onbranch-main.git\n',
    );
    fs.writeFileSync(
      path.join(repo, '.git', 'branch-feat.gitconfig'),
      '[remote "origin"]\n\turl = https://github.com/acme/onbranch-feat.git\n',
    );
    fs.appendFileSync(
      path.join(repo, '.git', 'config'),
      '\n[includeIf "onbranch:main"]\n\tpath = branch-main.gitconfig\n[includeIf "onbranch:feature"]\n\tpath = branch-feat.gitconfig\n',
    );

    // On main: resolves acme-onbranch-main, writes no cfg: fingerprint because onbranch: is dynamic.
    const rMain = spawnSync('bash', [GSTACK_SLUG], {
      cwd: repo,
      env: isoEnv({ GSTACK_HOME: brState }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(rMain.status, rMain.stderr).toBe(0);
    expect(rMain.stdout.match(/^SLUG=(.+)$/m)?.[1]).toBe('acme-onbranch-main');

    // Switch to branch 'feature' -> includeIf switches origin to acme/onbranch-feat.
    expect(spawnSync('git', ['-C', repo, 'checkout', '-q', '-b', 'feature'], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);

    // Warm caches MUST decline (no stale 'repo' hit).
    expect(readVersionedSlugCache(brState, repo)).toBeUndefined();
    const fastProbe = spawnSync(
      'bash',
      [
        '-c',
        `. ${JSON.stringify(GIT_FAST)}; gstack_fast_git_discover; gstack_fast_cached_slug ${JSON.stringify(brState)} "$_gg_common" "$_gg_root"; printf '%s' "$_gg_slug"`,
      ],
      { cwd: repo, env: isoEnv({ GSTACK_HOME: brState }), encoding: 'utf8', timeout: 15_000 },
    );
    expect(fastProbe.stdout).toBe('');

    // Both Bash and TS resolve the new branch-conditioned remote slug.
    const rFeat = spawnSync('bash', [GSTACK_SLUG], {
      cwd: repo,
      env: isoEnv({ GSTACK_HOME: brState }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(rFeat.status, rFeat.stderr).toBe(0);
    expect(rFeat.stdout.match(/^SLUG=(.+)$/m)?.[1]).toBe('acme-onbranch-feat');
    expect(slugFromEnvironment(brState, repo)).toBe('acme-onbranch-feat');
  });

  test('plain folder initialized with git init keeps its bucket and upgrades dir: .repo-identity in Bash and TS', async () => {
    const { slugFromEnvironment } = await import('../lib/bin-context');

    // Subcase A: plain folder -> git init (no remote) keeps bucket and upgrades dir: -> git:
    const dirBash = path.join(path.dirname(isoState), 'dir-to-git-bash');
    const dirTs = path.join(path.dirname(isoState), 'dir-to-git-ts');
    const folderA = path.join(path.dirname(isoState), 'scratch-a');
    const folderB = path.join(path.dirname(isoState), 'scratch-b');
    for (const [st, fld] of [[dirBash, folderA], [dirTs, folderB]] as const) {
      fs.mkdirSync(st, { recursive: true });
      fs.mkdirSync(fld, { recursive: true });
      fs.writeFileSync(path.join(fld, 'package.json'), '{"name":"scratch"}\n');
    }

    const rPreBash = spawnSync('bash', [GSTACK_SLUG], {
      cwd: folderA,
      env: isoEnv({ GSTACK_HOME: dirBash }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(rPreBash.status, rPreBash.stderr).toBe(0);
    expect(rPreBash.stdout.match(/^SLUG=(.+)$/m)?.[1]).toBe('scratch-a');
    fs.writeFileSync(path.join(dirBash, 'projects', 'scratch-a', 'learnings.jsonl'), '{"before":true}\n');
    expect(fs.readFileSync(path.join(dirBash, 'projects', 'scratch-a', '.repo-identity'), 'utf8').trim()).toBe(
      `dir:${fs.realpathSync(folderA)}`,
    );

    expect(slugFromEnvironment(dirTs, folderB)).toBe('scratch-b');
    fs.writeFileSync(path.join(dirTs, 'projects', 'scratch-b', 'learnings.jsonl'), '{"before":true}\n');
    expect(fs.readFileSync(path.join(dirTs, 'projects', 'scratch-b', '.repo-identity'), 'utf8').trim()).toBe(
      `dir:${fs.realpathSync(folderB)}`,
    );

    // Run git init in both folders: bucket stays scratch-a / scratch-b and .repo-identity upgrades to git:.
    expect(spawnSync('git', ['init', '-q', '-b', 'main', folderA], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);
    expect(spawnSync('git', ['init', '-q', '-b', 'main', folderB], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);

    const rPostBash = spawnSync('bash', [GSTACK_SLUG], {
      cwd: folderA,
      env: isoEnv({ GSTACK_HOME: dirBash }),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(rPostBash.status, rPostBash.stderr).toBe(0);
    expect(rPostBash.stdout.match(/^SLUG=(.+)$/m)?.[1]).toBe('scratch-a');
    expect(fs.readFileSync(path.join(dirBash, 'projects', 'scratch-a', '.repo-identity'), 'utf8').trim()).toBe(
      `git:${path.join(fs.realpathSync(folderA), '.git')}`,
    );
    expect(fs.readFileSync(path.join(dirBash, 'projects', 'scratch-a', 'learnings.jsonl'), 'utf8')).toContain('"before":true');

    expect(slugFromEnvironment(dirTs, folderB)).toBe('scratch-b');
    expect(fs.readFileSync(path.join(dirTs, 'projects', 'scratch-b', '.repo-identity'), 'utf8').trim()).toBe(
      `git:${path.join(fs.realpathSync(folderB), '.git')}`,
    );
    expect(fs.readFileSync(path.join(dirTs, 'projects', 'scratch-b', 'learnings.jsonl'), 'utf8')).toContain('"before":true');
  });

  test('local remotes /srv/app.git and /srv/app.git.git strip .git only once and keep distinct identities in Bash and TS', async () => {
    const { remoteIdentity } = await import('../lib/remote-identity');
    expect(remoteIdentity('/srv/app.git')).toBe('remote:/srv/app');
    expect(remoteIdentity('/srv/app.git.git')).toBe('remote:/srv/app.git');
    expect(remoteIdentity('/srv/app.git')).not.toBe(remoteIdentity('/srv/app.git.git'));
    const sh = spawnSync(
      'bash',
      [
        '-c',
        `. ${JSON.stringify(path.join(ROOT_DIR, 'bin', 'gstack-remote-identity.sh'))}; gstack_remote_identity /srv/app.git; printf '%s\n' "$_gri_identity"; gstack_remote_identity /srv/app.git.git; printf '%s\n' "$_gri_identity"`,
      ],
      { encoding: 'utf8', timeout: 15_000 },
    );
    expect(sh.status, sh.stderr).toBe(0);
    expect(sh.stdout.trim().split('\n')).toEqual(['remote:/srv/app', 'remote:/srv/app.git']);
  });

  test('a complex outer git ancestor never warm-caches over an inner repo, so an inner origin change is seen in Bash and TS', async () => {
    const { slugFromEnvironment, readVersionedSlugCache } = await import('../lib/bin-context');
    const bashState = path.join(isoTmp, 'nested-bash-state');
    const tsState = path.join(isoTmp, 'nested-ts-state');
    fs.mkdirSync(bashState, { recursive: true });
    fs.mkdirSync(tsState, { recursive: true });

    // Outer repo: no origin, one user-only [include] (complex config). Inner repo: its own origin.
    const outer = makeGitRepo('nested-complex/outer');
    fs.writeFileSync(path.join(outer, '.git', 'user.inc'), '[user]\n\tname = Outer Person\n');
    expect(spawnSync('git', ['-C', outer, 'config', '--local', 'include.path', 'user.inc'], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);
    const inner = makeGitRepo('nested-complex/outer/inner', 'https://github.com/acme/inner-a.git');

    const runBash = () => {
      const r = spawnSync('bash', [GSTACK_SLUG], { cwd: inner, env: isoEnv({ GSTACK_HOME: bashState }), encoding: 'utf8', timeout: 30_000 });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout.match(/^SLUG=(.+)$/m)?.[1];
    };
    expect(runBash()).toBe('acme-inner-a');
    expect(slugFromEnvironment(tsState, inner)).toBe('acme-inner-a');

    // Neither runtime records a cfg: fingerprint: the outer digest cannot see the inner origin.
    for (const state of [bashState, tsState]) {
      const v3Dir = path.join(state, 'slug-cache', 'v3');
      const entries = fs.readdirSync(v3Dir).map((f) => fs.readFileSync(path.join(v3Dir, f), 'utf8')).join('\n');
      expect(entries).toContain('v3:acme-inner-a');
      expect(entries).not.toContain('cfg:');
      expect(readVersionedSlugCache(state, inner)).toBeUndefined();
    }

    // The inner origin changes; the outer config is untouched. Both runtimes follow the new origin.
    expect(spawnSync('git', ['-C', inner, 'remote', 'set-url', 'origin', 'https://github.com/acme/inner-b.git'], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);
    for (const state of [bashState, tsState]) expect(readVersionedSlugCache(state, inner)).toBeUndefined();
    expect(runBash()).toBe('acme-inner-b');
    expect(slugFromEnvironment(tsState, inner)).toBe('acme-inner-b');
    expect(slugFromEnvironment(bashState, inner)).toBe('acme-inner-b');

    // A linked worktree nested inside its own complex repo shares one git dir and still hits warm.
    const solo = makeGitRepo('nested-complex/solo');
    fs.writeFileSync(path.join(solo, '.git', 'origin.inc'), '[remote "origin"]\n\turl = https://github.com/acme/solo.git\n');
    expect(spawnSync('git', ['-C', solo, 'config', '--local', 'include.path', 'origin.inc'], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);
    expect(
      spawnSync('git', ['-C', solo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-q', '-m', 'init'], {
        encoding: 'utf8',
        timeout: 15_000,
      }).status,
    ).toBe(0);
    const nestedWt = path.join(solo, '.wt', 'one');
    expect(spawnSync('git', ['-C', solo, 'worktree', 'add', '-q', '-b', 'wt-one', nestedWt], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);
    const wtRes = spawnSync('bash', [GSTACK_SLUG], { cwd: nestedWt, env: isoEnv({ GSTACK_HOME: bashState }), encoding: 'utf8', timeout: 30_000 });
    expect(wtRes.status, wtRes.stderr).toBe(0);
    expect(wtRes.stdout.match(/^SLUG=(.+)$/m)?.[1]).toBe('acme-solo');
    expect(readVersionedSlugCache(bashState, nestedWt)).toBe('acme-solo');
  });

  test('no-remote folders whose names have no usable letter or digit get distinct owned local-<8hex> slugs, identical in Bash and TS', async () => {
    const { slugFromEnvironment } = await import('../lib/bin-context');
    const { createHash } = await import('crypto');
    const localSlug = (identity: string) => `local-${createHash('sha256').update(identity).digest('hex').slice(0, 8)}`;

    for (const starter of ['bash', 'ts'] as const) {
      const state = path.join(isoTmp, `nonascii-${starter}-state`);
      fs.mkdirSync(state, { recursive: true });
      const tokyo = path.join(isoTmp, `nonascii-${starter}`, '東京');
      const osaka = path.join(isoTmp, `nonascii-${starter}`, '大阪');
      fs.mkdirSync(tokyo, { recursive: true });
      fs.mkdirSync(osaka, { recursive: true });

      const runBash = (cwd: string) => {
        const r = spawnSync('bash', [GSTACK_SLUG], { cwd, env: isoEnv({ GSTACK_HOME: state }), encoding: 'utf8', timeout: 30_000 });
        expect(r.status, r.stderr).toBe(0);
        return r.stdout.match(/^SLUG=(.*)$/m)?.[1] ?? '';
      };
      const first = (cwd: string) => (starter === 'bash' ? runBash(cwd) : slugFromEnvironment(state, cwd));
      const other = (cwd: string) => (starter === 'bash' ? slugFromEnvironment(state, cwd) : runBash(cwd));

      const tokyoSlug = first(tokyo);
      const osakaSlug = first(osaka);
      expect(tokyoSlug).toBe(localSlug(`dir:${tokyo}`));
      expect(osakaSlug).toBe(localSlug(`dir:${osaka}`));
      expect(tokyoSlug).toMatch(/^local-[0-9a-f]{8}$/);
      expect(osakaSlug).not.toBe(tokyoSlug);
      expect(other(tokyo)).toBe(tokyoSlug);
      expect(other(osaka)).toBe(osakaSlug);

      // Each bucket is claimed by its own folder, and nothing lands in a shared or unnamed bucket.
      expect(fs.readFileSync(path.join(state, 'projects', tokyoSlug, '.repo-identity'), 'utf8').trim()).toBe(`dir:${tokyo}`);
      expect(fs.readFileSync(path.join(state, 'projects', osakaSlug, '.repo-identity'), 'utf8').trim()).toBe(`dir:${osaka}`);
      expect(fs.readdirSync(path.join(state, 'projects')).sort()).toEqual([osakaSlug, tokyoSlug].sort());

      // `git init` with a cold slug cache keeps the same bucket and upgrades its owner to git:.
      fs.writeFileSync(path.join(state, 'projects', tokyoSlug, 'learnings.jsonl'), '{"before":true}\n');
      fs.rmSync(path.join(state, 'slug-cache'), { recursive: true, force: true });
      expect(spawnSync('git', ['init', '-q', '-b', 'main', tokyo], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);
      expect(first(tokyo)).toBe(tokyoSlug);
      expect(other(tokyo)).toBe(tokyoSlug);
      expect(fs.readFileSync(path.join(state, 'projects', tokyoSlug, '.repo-identity'), 'utf8').trim()).toBe(`git:${path.join(tokyo, '.git')}`);
    }
  });
  test('a changed origin URL files under a new bucket, and --adopt-legacy --from brings the earlier bucket back, Bash-first and TS-first', async () => {
    const { slugFromEnvironment } = await import('../lib/bin-context');
    for (const starter of ['bash', 'ts'] as const) {
      const state = path.join(isoTmp, `rename-${starter}-state`);
      fs.mkdirSync(state, { recursive: true });
      const work = makeGitRepo(`rename-${starter}/widget`, 'https://github.com/oldorg/widget.git');
      const bash = (args: string[] = []) =>
        spawnSync('bash', [GSTACK_SLUG, ...args], { cwd: work, env: isoEnv({ GSTACK_HOME: state }), encoding: 'utf8', timeout: 30_000 });
      const bashSlug = () => {
        const r = bash();
        expect(r.status, r.stderr).toBe(0);
        return { slug: r.stdout.match(/^SLUG=(.+)$/m)?.[1] ?? '', stderr: r.stderr };
      };
      const resolve = () => (starter === 'bash' ? bashSlug().slug : slugFromEnvironment(state, work));

      expect(resolve()).toBe('oldorg-widget');
      fs.writeFileSync(path.join(state, 'projects', 'oldorg-widget', 'learnings.jsonl'), '{"key":"kept"}\n');

      // The repository is renamed and the checkout follows it with `git remote set-url`.
      expect(spawnSync('git', ['-C', work, 'remote', 'set-url', 'origin', 'https://github.com/neworg/widget.git'], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);
      const moved = starter === 'bash' ? bashSlug() : { slug: slugFromEnvironment(state, work), stderr: '' };
      expect(moved.slug).toBe('neworg-widget');
      if (starter === 'bash') expect(moved.stderr).toContain('gstack-slug --adopt-legacy --from oldorg-widget');
      // Both runtimes agree, the old bucket keeps its owner, and nothing was merged on its own.
      expect(bashSlug().slug).toBe('neworg-widget');
      expect(slugFromEnvironment(state, work)).toBe('neworg-widget');
      expect(fs.readFileSync(path.join(state, 'projects', 'oldorg-widget', '.repo-identity'), 'utf8').trim()).toBe('remote:github.com/oldorg/widget');
      expect(fs.existsSync(path.join(state, 'projects', 'neworg-widget', 'learnings.jsonl'))).toBe(false);

      // The earlier bucket is named for skill start and can be adopted; an unrelated owned bucket still cannot.
      expect(bash(['--get', 'FORMER_SLUGS']).stdout.trim()).toBe('oldorg-widget');
      fs.mkdirSync(path.join(state, 'projects', 'other-app'), { recursive: true });
      fs.writeFileSync(path.join(state, 'projects', 'other-app', '.repo-identity'), 'remote:github.com/other/app\n');
      fs.writeFileSync(path.join(state, 'projects', 'other-app', 'learnings.jsonl'), '{"key":"foreign"}\n');
      expect(bash(['--adopt-legacy', '--from', 'other-app']).status).not.toBe(0);
      const adopt = bash(['--adopt-legacy', '--from', 'oldorg-widget']);
      expect(adopt.status, adopt.stderr).toBe(0);
      expect(fs.readFileSync(path.join(state, 'projects', 'neworg-widget', 'learnings.jsonl'), 'utf8')).toContain('"key":"kept"');
      expect(fs.readFileSync(path.join(state, 'projects', 'oldorg-widget', 'learnings.jsonl'), 'utf8')).toContain('"key":"kept"');
      expect(bash(['--get', 'FORMER_SLUGS']).stdout.trim()).toBe('');

      // A case-only URL change is the same story: a new bucket, the previous one adoptable.
      expect(spawnSync('git', ['-C', work, 'remote', 'set-url', 'origin', 'https://github.com/NewOrg/widget.git'], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);
      const cased = resolve();
      expect(cased).toMatch(/^NewOrg-widget(-[0-9a-f]{8})?$/);
      expect(bashSlug().slug).toBe(cased);
      expect(slugFromEnvironment(state, work)).toBe(cased);
      expect(bash(['--get', 'FORMER_SLUGS']).stdout.trim()).toBe('neworg-widget');
      expect(bash(['--adopt-legacy', '--from', 'neworg-widget']).status).toBe(0);
      expect(fs.readFileSync(path.join(state, 'projects', cased, 'learnings.jsonl'), 'utf8')).toContain('"key":"kept"');
    }
  });

  test('a synced dot-prefixed bucket owned by the same remote is reused on a cold cache in Bash and TS', async () => {
    const { slugFromEnvironment } = await import('../lib/bin-context');
    for (const starter of ['bash', 'ts'] as const) {
      const state = path.join(isoTmp, `dot-${starter}-state`);
      fs.mkdirSync(path.join(state, 'projects', '.dotfiles'), { recursive: true });
      fs.writeFileSync(path.join(state, 'projects', '.dotfiles', '.repo-identity'), 'remote:github.com/acme/dots\n');
      fs.writeFileSync(path.join(state, 'projects', '.dotfiles', 'learnings.jsonl'), '{"key":"dot"}\n');
      const work = makeGitRepo(`dot-${starter}/dots`, 'https://github.com/acme/dots.git');
      const runBash = () => {
        const r = spawnSync('bash', [GSTACK_SLUG], { cwd: work, env: isoEnv({ GSTACK_HOME: state }), encoding: 'utf8', timeout: 30_000 });
        expect(r.status, r.stderr).toBe(0);
        return r.stdout.match(/^SLUG=(.+)$/m)?.[1];
      };
      expect(starter === 'bash' ? runBash() : slugFromEnvironment(state, work)).toBe('.dotfiles');
      expect(starter === 'bash' ? slugFromEnvironment(state, work) : runBash()).toBe('.dotfiles');
      expect(fs.readdirSync(path.join(state, 'projects'))).toEqual(['.dotfiles']);
    }
  });

  test('fresh-machine markerless legacy bucket is surfaced in .former-slugs and adoptable in Bash and TS', async () => {
    const { slugFromEnvironment } = await import('../lib/bin-context');
    for (const starter of ['bash', 'ts'] as const) {
      const state = path.join(isoTmp, `fresh-restore-${starter}-state`);
      fs.mkdirSync(path.join(state, 'projects', 'acme-widget'), { recursive: true });
      fs.writeFileSync(path.join(state, 'projects', 'acme-widget', 'learnings.jsonl'), '{"key":"restored"}\n');
      const work = makeGitRepo(`fresh-restore-${starter}/widget`, 'https://github.com/acme/widget.git');
      const bash = (args: string[] = []) =>
        spawnSync('bash', [GSTACK_SLUG, ...args], { cwd: work, env: isoEnv({ GSTACK_HOME: state }), encoding: 'utf8', timeout: 30_000 });
      const bashSlug = () => {
        const r = bash();
        expect(r.status, r.stderr).toBe(0);
        return r.stdout.match(/^SLUG=(.+)$/m)?.[1] ?? '';
      };

      const isolated = starter === 'bash' ? bashSlug() : slugFromEnvironment(state, work);
      expect(isolated).toMatch(/^acme-widget-[0-9a-f]{8}$/);
      expect(bashSlug()).toBe(isolated);
      expect(slugFromEnvironment(state, work)).toBe(isolated);
      expect(fs.existsSync(path.join(state, 'projects', 'acme-widget', '.repo-identity'))).toBe(false);

      // The unowned legacy bucket is listed in FORMER_SLUGS, surfaced by skill start, and adoptable.
      expect(bash(['--get', 'FORMER_SLUGS']).stdout.trim()).toBe('acme-widget');
      const startRes = spawnSync('bash', [SKILL_START], { cwd: work, env: isoEnv({ GSTACK_HOME: state }), encoding: 'utf8', timeout: 30_000 });
      expect(startRes.status, startRes.stderr).toBe(0);
      expect(startRes.stdout).toContain('gstack-slug --adopt-legacy --from acme-widget');

      const adopt = bash(['--adopt-legacy', '--from', 'acme-widget']);
      expect(adopt.status, adopt.stderr).toBe(0);
      expect(fs.readFileSync(path.join(state, 'projects', isolated, 'learnings.jsonl'), 'utf8')).toContain('"key":"restored"');
      expect(bash(['--get', 'FORMER_SLUGS']).stdout.trim()).toBe('');

      // Once dismissed or adopted, warm runs must not re-add it to .former-slugs.
      expect(bashSlug()).toBe(isolated);
      expect(slugFromEnvironment(state, work)).toBe(isolated);
      expect(bash(['--get', 'FORMER_SLUGS']).stdout.trim()).toBe('');
    }
  }, 30_000);

  test('a .gstack-project checkout whose origin URL changes records prev: and .former-slugs so --adopt-legacy --from works in Bash and TS', async () => {
    const { slugFromEnvironment } = await import('../lib/bin-context');
    for (const starter of ['bash', 'ts'] as const) {
      const state = path.join(isoTmp, `marker-rename-${starter}-state`);
      const work = makeGitRepo(`marker-rename-${starter}/marked`, 'https://github.com/oldorg/marked.git');
      fs.writeFileSync(path.join(work, '.gstack-project'), '');
      const bash = (args: string[] = []) =>
        spawnSync('bash', [GSTACK_SLUG, ...args], { cwd: work, env: isoEnv({ GSTACK_HOME: state }), encoding: 'utf8', timeout: 30_000 });
      const bashSlug = () => {
        const r = bash();
        expect(r.status, r.stderr).toBe(0);
        return { slug: r.stdout.match(/^SLUG=(.+)$/m)?.[1] ?? '', stderr: r.stderr };
      };

      expect(starter === 'bash' ? bashSlug().slug : slugFromEnvironment(state, work)).toBe('oldorg-marked');
      fs.writeFileSync(path.join(state, 'projects', 'oldorg-marked', 'learnings.jsonl'), '{"key":"marked-kept"}\n');

      expect(spawnSync('git', ['-C', work, 'remote', 'set-url', 'origin', 'https://github.com/neworg/marked.git'], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);
      const moved = starter === 'bash' ? bashSlug() : { slug: slugFromEnvironment(state, work), stderr: '' };
      expect(moved.slug).toBe('neworg-marked');
      if (starter === 'bash') expect(moved.stderr).toContain('gstack-slug --adopt-legacy --from oldorg-marked');
      expect(bashSlug().slug).toBe('neworg-marked');
      expect(slugFromEnvironment(state, work)).toBe('neworg-marked');
      expect(fs.readFileSync(path.join(state, 'projects', 'oldorg-marked', '.repo-identity'), 'utf8').trim()).toBe('remote:github.com/oldorg/marked');

      // Earlier bucket is listed and adoptable; an unrelated owned bucket is still refused.
      expect(bash(['--get', 'FORMER_SLUGS']).stdout.trim()).toBe('oldorg-marked');
      fs.mkdirSync(path.join(state, 'projects', 'other-marked'), { recursive: true });
      fs.writeFileSync(path.join(state, 'projects', 'other-marked', '.repo-identity'), 'remote:github.com/other/marked\n');
      fs.writeFileSync(path.join(state, 'projects', 'other-marked', 'learnings.jsonl'), '{"key":"foreign"}\n');
      expect(bash(['--adopt-legacy', '--from', 'other-marked']).status).not.toBe(0);
      const adopt = bash(['--adopt-legacy', '--from', 'oldorg-marked']);
      expect(adopt.status, adopt.stderr).toBe(0);
      expect(fs.readFileSync(path.join(state, 'projects', 'neworg-marked', 'learnings.jsonl'), 'utf8')).toContain('"key":"marked-kept"');
      expect(bash(['--get', 'FORMER_SLUGS']).stdout.trim()).toBe('');
    }
  });

  test('v2-cached checkout whose remote previously changed upgrades with .former-slugs, notice, and --adopt-legacy --from in Bash and TS', async () => {
    const { slugFromEnvironment } = await import('../lib/bin-context');
    for (const starter of ['bash', 'ts'] as const) {
      const state = path.join(isoTmp, `v2-renamed-${starter}-state`);
      fs.mkdirSync(path.join(state, 'slug-cache'), { recursive: true });
      fs.mkdirSync(path.join(state, 'projects', 'owner-oldname', 'checkpoints'), { recursive: true });
      const work = makeGitRepo(`v2-renamed-${starter}/repo`, 'https://github.com/owner/oldname.git');
      const realWork = fs.realpathSync(work);
      const v2Key = path.join(realWork, '.git').replace(/\//g, '_');
      fs.writeFileSync(path.join(state, 'slug-cache', v2Key), 'v2:owner-oldname');
      fs.writeFileSync(path.join(state, 'projects', 'owner-oldname', 'learnings.jsonl'), '{"key":"v2-kept"}\n');
      fs.writeFileSync(
        path.join(state, 'projects', 'owner-oldname', 'checkpoints', '20260101-000000-old.md'),
        `---\nbranch: main\nremote: github.com/owner/oldname\nproject_root: ${realWork}\n---\n# old checkpoint\n`,
      );
      // Unrelated legacy bucket with foreign checkpoints must remain non-adoptable.
      fs.mkdirSync(path.join(state, 'projects', 'other-foreign', 'checkpoints'), { recursive: true });
      fs.writeFileSync(
        path.join(state, 'projects', 'other-foreign', 'checkpoints', '20260101-000000-other.md'),
        '---\nbranch: main\nremote: github.com/other/foreign\n---\n# foreign\n',
      );

      // Remote changed under v2 before upgrading to v3.
      expect(spawnSync('git', ['-C', work, 'remote', 'set-url', 'origin', 'https://github.com/owner/newname.git'], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);

      const bash = (args: string[] = []) =>
        spawnSync('bash', [GSTACK_SLUG, ...args], { cwd: work, env: isoEnv({ GSTACK_HOME: state }), encoding: 'utf8', timeout: 30_000 });
      const bashSlug = () => {
        const r = bash();
        expect(r.status, r.stderr).toBe(0);
        return { slug: r.stdout.match(/^SLUG=(.+)$/m)?.[1] ?? '', stderr: r.stderr };
      };

      const upgraded = starter === 'bash' ? bashSlug() : { slug: slugFromEnvironment(state, work), stderr: '' };
      expect(upgraded.slug).toMatch(/^owner-oldname-[0-9a-f]{8}$/);
      if (starter === 'bash') expect(upgraded.stderr).toContain('gstack-slug --adopt-legacy --from owner-oldname');

      // Isolation preserved: old v2 bucket stays untouched and unowned; both runtimes agree.
      expect(bashSlug().slug).toBe(upgraded.slug);
      expect(slugFromEnvironment(state, work)).toBe(upgraded.slug);
      expect(fs.existsSync(path.join(state, 'projects', 'owner-oldname', '.repo-identity'))).toBe(false);
      expect(fs.existsSync(path.join(state, 'projects', upgraded.slug, 'learnings.jsonl'))).toBe(false);

      // Former v2 bucket is surfaced in FORMER_SLUGS, skill start, and adoptable via --adopt-legacy --from.
      expect(bash(['--get', 'FORMER_SLUGS']).stdout.trim()).toBe('owner-oldname');
      const startRes = spawnSync('bash', [SKILL_START], { cwd: work, env: isoEnv({ GSTACK_HOME: state }), encoding: 'utf8', timeout: 30_000 });
      expect(startRes.status, startRes.stderr).toBe(0);
      expect(startRes.stdout).toContain('gstack-slug --adopt-legacy --from owner-oldname');

      // Unrelated foreign legacy bucket is still refused.
      expect(bash(['--adopt-legacy', '--from', 'other-foreign']).status).not.toBe(0);

      // Adopting the prior v2 bucket brings learnings over and clears FORMER_SLUGS.
      const adopt = bash(['--adopt-legacy', '--from', 'owner-oldname']);
      expect(adopt.status, adopt.stderr).toBe(0);
      expect(fs.readFileSync(path.join(state, 'projects', upgraded.slug, 'learnings.jsonl'), 'utf8')).toContain('"key":"v2-kept"');
      expect(fs.readFileSync(path.join(state, 'projects', 'owner-oldname', 'learnings.jsonl'), 'utf8')).toContain('"key":"v2-kept"');
      expect(bash(['--get', 'FORMER_SLUGS']).stdout.trim()).toBe('');

      // Fail-closed guard: if another repo later claims owner-oldname, --adopt-legacy --from refuses.
      fs.writeFileSync(path.join(state, 'projects', 'owner-oldname', '.repo-identity'), 'remote:github.com/owner/oldname\n');
      expect(bash(['--adopt-legacy', '--from', 'owner-oldname']).status).not.toBe(0);

      // Same v2 upgrade path under a .gstack-project marker checkout.
      const mState = path.join(isoTmp, `v2-renamed-marker-${starter}-state`);
      const mWork = makeGitRepo(`v2-renamed-marker-${starter}/marked`, 'https://github.com/owner/oldmarked.git');
      fs.writeFileSync(path.join(mWork, '.gstack-project'), '');
      const mReal = fs.realpathSync(mWork);
      const mKey = mReal.replace(/%/g, '%25').replace(/_/g, '%5f').replace(/\//g, '_');
      fs.mkdirSync(path.join(mState, 'slug-cache', 'marker'), { recursive: true });
      fs.writeFileSync(path.join(mState, 'slug-cache', 'marker', mKey), 'v2:owner-oldmarked');
      fs.mkdirSync(path.join(mState, 'projects', 'owner-oldmarked', 'checkpoints'), { recursive: true });
      fs.writeFileSync(path.join(mState, 'projects', 'owner-oldmarked', 'learnings.jsonl'), '{"key":"v2-marked"}\n');
      fs.writeFileSync(
        path.join(mState, 'projects', 'owner-oldmarked', 'checkpoints', '20260101-000000-old.md'),
        `---\nbranch: main\nremote: github.com/owner/oldmarked\nproject_root: ${mReal}\n---\n# old\n`,
      );
      expect(spawnSync('git', ['-C', mWork, 'remote', 'set-url', 'origin', 'https://github.com/owner/newmarked.git'], { encoding: 'utf8', timeout: 15_000 }).status).toBe(0);
      const mBash = (args: string[] = []) =>
        spawnSync('bash', [GSTACK_SLUG, ...args], { cwd: mWork, env: isoEnv({ GSTACK_HOME: mState }), encoding: 'utf8', timeout: 30_000 });
      const mUp = starter === 'bash'
        ? (() => { const r = mBash(); expect(r.status, r.stderr).toBe(0); return { slug: r.stdout.match(/^SLUG=(.+)$/m)?.[1] ?? '', stderr: r.stderr }; })()
        : { slug: slugFromEnvironment(mState, mWork), stderr: '' };
      expect(mUp.slug).toMatch(/^owner-oldmarked-[0-9a-f]{8}$/);
      if (starter === 'bash') expect(mUp.stderr).toContain('gstack-slug --adopt-legacy --from owner-oldmarked');
      expect(mBash(['--get', 'FORMER_SLUGS']).stdout.trim()).toBe('owner-oldmarked');
      const mAdopt = mBash(['--adopt-legacy', '--from', 'owner-oldmarked']);
      expect(mAdopt.status, mAdopt.stderr).toBe(0);
      expect(fs.readFileSync(path.join(mState, 'projects', mUp.slug, 'learnings.jsonl'), 'utf8')).toContain('"key":"v2-marked"');
    }
  }, 30_000);
});
