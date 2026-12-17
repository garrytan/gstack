/**
 * `gstack-slug --get NAME` (#2763): skill bash blocks read one raw value with
 * a plain assignment, because worktree-isolated Claude Code sessions refuse
 * `eval "$(gstack-slug)"`. Each value must equal what the eval form sets.
 */
import { describe, test, expect } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { repoBranch, slugFromEnvironment } from '../lib/bin-context';
import { gitCatFileBatch, readRefVersionObjects } from '../lib/git-cat-file-batch';
import { reviewPaths } from '../lib/ship-budget';

const BIN = path.join(path.resolve(import.meta.dir, '..'), 'bin', 'gstack-slug');

function sh(script: string, cwd: string, env: Record<string, string>) {
  return spawnSync('bash', ['-c', script, 'sh', BIN], {
    cwd, encoding: 'utf-8', timeout: 30_000,
    env: { PATH: process.env.PATH ?? '', USERPROFILE: '', ...env },
  });
}

describe('gstack-slug --get', () => {
  test('SLUG, BRANCH and the identity fields equal the eval values, including a root with spaces', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gslug-get-'));
    const repo = path.join(tmp, 'my repo');
    try {
      fs.mkdirSync(repo);
      const git = (...args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf-8', timeout: 30_000 });
      expect(git('init', '-q', '-b', 'feat/get-mode').status).toBe(0);
      expect(git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init').status).toBe(0);
      expect(git('remote', 'add', 'origin', 'https://github.com/acme/widgets.git').status).toBe(0);
      const env = { HOME: path.join(tmp, 'home'), GSTACK_HOME: path.join(tmp, 'state') };
      const evaluated = sh('eval "$("$1" --identity)"; printf "%s\\n" "$SLUG" "$BRANCH" "$PROJECT_REMOTE" "$PROJECT_ROOT" "$LEGACY_SLUG"', repo, env);
      expect(evaluated.status, evaluated.stderr).toBe(0);
      const [slug, branch, remote, root, legacy] = evaluated.stdout.split('\n');
      expect(slug).toBe('acme-widgets');
      expect(branch).toBe('feat-get-mode');
      expect(root).toBe(fs.realpathSync(repo));
      const want: Record<string, string> = { SLUG: slug!, BRANCH: branch!, PROJECT_REMOTE: remote!, PROJECT_ROOT: root!, LEGACY_SLUG: legacy! };
      for (const [name, value] of Object.entries(want)) {
        const got = sh(`V=$("$1" --get ${name}) || exit 9; printf '%s' "$V"`, repo, env);
        expect(got.status, `${name}: ${got.stderr}`).toBe(0);
        expect(got.stdout, name).toBe(value);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('the GSTACK_PROJECT_SLUG pin applies, and an unknown name is a usage error with empty stdout', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gslug-get-'));
    try {
      const env = { HOME: tmp, GSTACK_HOME: path.join(tmp, 'state'), GSTACK_PROJECT_SLUG: 'pinned-slug' };
      expect(sh('"$1" --get SLUG', tmp, env).stdout).toBe('pinned-slug\n');
      const bad = sh('"$1" --get NOPE', tmp, env);
      expect(bad.status).toBe(2);
      expect(bad.stdout).toBe('');
      expect(bad.stderr).toContain('usage: gstack-slug --get');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('--repo matches --get REPO_SLUG and BRANCH while ignoring .gstack-project markers, and native reviewPaths agrees', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gslug-repo-'));
    const home = path.join(tmp, 'home');
    const umbrella = path.join(home, 'umbrella');
    const repo = path.join(umbrella, 'child-repo');
    const state = path.join(tmp, 'state');
    try {
      fs.mkdirSync(repo, { recursive: true });
      fs.writeFileSync(path.join(umbrella, '.gstack-project'), '');
      const git = (...args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf-8', timeout: 30_000 });
      expect(git('init', '-q', '-b', 'feat/repo-mode').status).toBe(0);
      expect(git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init').status).toBe(0);
      expect(git('remote', 'add', 'origin', 'https://github.com/acme/widgets.git').status).toBe(0);
      const env = { HOME: home, GSTACK_HOME: state, GSTACK_STATE_ROOT: state };
      const evaluated = sh('eval "$("$1" --repo)"; printf "%s\n%s" "$SLUG" "$BRANCH"', repo, env);
      expect(evaluated.status, evaluated.stderr).toBe(0);
      expect(evaluated.stdout).toBe('acme-widgets\nfeat-repo-mode');
      expect(repoBranch(repo, { ...process.env, ...env })).toBe('feat-repo-mode');
      const paths = reviewPaths(repo, { ...process.env, ...env });
      expect(paths.marker).toBe(path.join(state, 'projects', 'acme-widgets', 'feat-repo-mode-ship-budget.json'));
      expect(paths.reviewLog).toBe(path.join(state, 'projects', 'acme-widgets', 'feat-repo-mode-reviews.jsonl'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  test('slugFromEnvironment invalidates warm v3 cache when [include] ~/extra.gitconfig under custom env.HOME changes origin', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gslug-env-inc-'));
    const home = path.join(tmp, 'home');
    const repo = path.join(tmp, 'repo');
    const state = path.join(tmp, 'state');
    try {
      fs.mkdirSync(home, { recursive: true });
      fs.mkdirSync(repo, { recursive: true });
      const git = (...args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf-8', timeout: 30_000 });
      expect(git('init', '-q', '-b', 'main').status).toBe(0);
      expect(git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init').status).toBe(0);
      fs.writeFileSync(path.join(home, 'extra.gitconfig'), '[remote "origin"]\n\turl = https://github.com/acme/repo-one.git\n');
      fs.appendFileSync(path.join(repo, '.git', 'config'), '[include]\n\tpath = ~/extra.gitconfig\n');
      const env = { ...process.env, HOME: home, USERPROFILE: home, GSTACK_HOME: state, GSTACK_STATE_ROOT: state };
      expect(slugFromEnvironment(state, repo, { scope: 'repository', env })).toBe('acme-repo-one');
      fs.writeFileSync(path.join(home, 'extra.gitconfig'), '[remote "origin"]\n\turl = https://github.com/acme/repo-two.git\n');
      expect(slugFromEnvironment(state, repo, { scope: 'repository', env })).toBe('acme-repo-two');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  test('slugFromEnvironment threads custom env.HOME into hasCompetingCacheEntry on empty unowned base bucket', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gslug-env-compete-'));
    const home = path.join(tmp, 'home');
    const repoA = path.join(tmp, 'repo-a');
    const repoB = path.join(tmp, 'repo-b');
    const state = path.join(tmp, 'state');
    try {
      fs.mkdirSync(home, { recursive: true });
      fs.mkdirSync(repoA, { recursive: true });
      fs.mkdirSync(repoB, { recursive: true });
      const git = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf-8', timeout: 30_000 });
      expect(git(repoA, 'init', '-q', '-b', 'main').status).toBe(0);
      expect(git(repoA, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init').status).toBe(0);
      fs.writeFileSync(path.join(home, 'extra.gitconfig'), '[remote "origin"]\n\turl = https://github.com/acme/repo-one.git\n');
      fs.appendFileSync(path.join(repoA, '.git', 'config'), '[include]\n\tpath = ~/extra.gitconfig\n');

      const env = { ...process.env, HOME: home, USERPROFILE: home, GSTACK_HOME: state, GSTACK_STATE_ROOT: state };
      expect(slugFromEnvironment(state, repoA, { scope: 'repository', env })).toBe('acme-repo-one');

      // Leave the base bucket empty/unowned and drop v3 cache so inspectCompetingCacheEntries
      // must re-read repoA's [include] ~/extra.gitconfig using the caller's custom env.HOME.
      const idFile = path.join(state, 'projects', 'acme-repo-one', '.repo-identity');
      expect(fs.existsSync(idFile)).toBe(true);
      fs.rmSync(idFile);
      fs.rmSync(path.join(state, 'slug-cache', 'v3'), { recursive: true, force: true });

      expect(git(repoB, 'init', '-q', '-b', 'main').status).toBe(0);
      expect(git(repoB, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init').status).toBe(0);
      expect(git(repoB, 'remote', 'add', 'origin', 'https://github.com/acme/repo-one.git').status).toBe(0);

      // Same remote identity as repoA -> must recognize repoA as same-identity and keep base slug 'acme-repo-one'.
      const slugB = slugFromEnvironment(state, repoB, { scope: 'repository', env });
      expect(slugB).toBe('acme-repo-one');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  test('repoBranch handles detached HEAD, packed refs, unborn HEAD, linked worktrees, and non-repo dirs', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gslug-branch-'));
    const repo = path.join(tmp, 'repo');
    const wt = path.join(tmp, 'wt');
    const nonRepo = path.join(tmp, 'plain');
    try {
      fs.mkdirSync(repo, { recursive: true });
      fs.mkdirSync(nonRepo, { recursive: true });
      expect(repoBranch(nonRepo)).toBe('unknown');
      const git = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf-8', timeout: 30_000 });
      expect(git(repo, 'init', '-q', '-b', 'feat/unborn').status).toBe(0);
      expect(repoBranch(repo)).toBe('unknown');
      expect(git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init').status).toBe(0);
      expect(git(repo, 'pack-refs', '--all').status).toBe(0);
      expect(repoBranch(repo)).toBe('feat-unborn');
      expect(git(repo, 'worktree', 'add', '-q', '-b', 'wt/branch', wt).status).toBe(0);
      expect(repoBranch(wt)).toBe('wt-branch');
      const sha = git(repo, 'rev-parse', 'HEAD').stdout.trim();
      expect(git(repo, 'checkout', '-q', '--detach', sha).status).toBe(0);
      expect(repoBranch(repo)).toBe('HEAD');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  test('gstack-review-log and gstack-review-read fail closed when gstack-slug --repo fails', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gslug-failclosed-'));
    const root = path.resolve(import.meta.dir, '..');
    const binDir = path.join(tmp, 'bin');
    const state = path.join(tmp, 'state');
    try {
      fs.mkdirSync(binDir, { recursive: true });
      for (const name of ['gstack-review-log', 'gstack-review-read', 'gstack-state-root.sh', 'gstack-wtree']) {
        fs.copyFileSync(path.join(root, 'bin', name), path.join(binDir, name));
        fs.chmodSync(path.join(binDir, name), 0o755);
      }
      fs.writeFileSync(path.join(binDir, 'gstack-slug'), '#!/usr/bin/env bash\nexit 1\n', { mode: 0o755 });
      const env = { PATH: process.env.PATH ?? '', HOME: tmp, GSTACK_HOME: state, GSTACK_STATE_ROOT: state };
      const logRes = spawnSync('bash', [path.join(binDir, 'gstack-review-log'), '--start', 'review'], { cwd: tmp, env, encoding: 'utf8', timeout: 15_000 });
      expect(logRes.status).not.toBe(0);
      const readRes = spawnSync('bash', [path.join(binDir, 'gstack-review-read')], { cwd: tmp, env, encoding: 'utf8', timeout: 15_000 });
      expect(readRes.status).not.toBe(0);
      expect(fs.existsSync(path.join(state, 'projects', '-reviews.jsonl'))).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  test('gitCatFileBatch rejects newline specs and readRefVersionObjects reads blobs and checks fallback .ok', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gslug-batch-'));
    try {
      const git = (...args: string[]) => spawnSync('git', args, { cwd: tmp, encoding: 'utf-8', timeout: 15_000 });
      expect(git('init', '-q', '-b', 'main').status).toBe(0);
      fs.writeFileSync(path.join(tmp, 'VERSION'), '1.2.3\n');
      expect(git('add', 'VERSION').status).toBe(0);
      expect(git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init').status).toBe(0);
      expect(gitCatFileBatch(tmp, ['HEAD^{tree}\nHEAD:VERSION'])).toBeNull();
      const obj = readRefVersionObjects(tmp, 'HEAD', () => ({ ok: false, out: 'should-not-use' }));
      expect(obj.treeOid).toMatch(/^[0-9a-f]{40,}$/);
      expect(obj.pinOut).toBe('');
      expect(obj.versionShow('VERSION')).toEqual({ ok: true, out: '1.2.3' });
      const fbOnly = readRefVersionObjects(tmp, 'bad\nref', () => ({ ok: false, out: 'err-text' }));
      expect(fbOnly.treeOid).toBe('');
      expect(fbOnly.pinOut).toBe('');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
