/**
 * A contributor sets `branch.<name>.pushRemote` or `remote.pushDefault` so that git pushes to their fork. The ship has to push
 * there too, compare the commits with that repository instead of origin, and name the fork's branch in the pull request.
 * Real local repositories, because the behavior under test is git's own.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pushDestination } from '../lib/push-destination';
import { lineOf, RELEASE, shipFixture, type ShipFx } from './helpers/ship-bin-fixture';

setDefaultTimeout(180_000);
const POST = path.join(path.dirname(RELEASE), 'gstack-post');
/** Made up, and put together here so this file never holds a key-shaped line. */
const KEY = ['ghp', 'Zq8Lm2Xv7Nc4Rt9Wy1Kp6Hd3Fs5Gb0Jx8Ue2'].join('_');
const fixtures: ShipFx[] = [];
afterEach(() => { while (fixtures.length) fixtures.pop()!.cleanup(); });

/** The ship fixture plus a remote `fork`: a second bare repository that holds main and nothing else. */
function withFork(...a: Parameters<typeof shipFixture>) {
  const f = shipFixture(...a);
  fixtures.push(f);
  const url = path.join(f.root, 'fork.git');
  const git = (...args: string[]) => { const r = f.git(...args); expect(r.status, `git ${args.join(' ')}: ${r.stderr}`).toBe(0); return r.stdout.trim(); };
  git('init', '-q', '--bare', '-b', 'main', url);
  git('remote', 'add', 'fork', url);
  git('push', '-q', url, 'main');
  const at = (remote: string, branch = 'feat') => git('ls-remote', '--heads', remote, `refs/heads/${branch}`).split(/\s/)[0]!;
  const push = () => f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']);
  return { f, git, at, push, url };
}

describe('gstack-ship-release push goes where git pushes the branch', () => {
  test('pushRemote, then pushDefault, name the remote; with neither, origin gets it, also from a branch that tracks the fork', () => {
    const cases: Array<[Record<string, string>, string]> = [
      [{ 'branch.feat.pushRemote': 'fork' }, 'fork'],
      [{ 'remote.pushDefault': 'fork' }, 'fork'],
      [{ 'branch.feat.pushRemote': 'origin', 'remote.pushDefault': 'fork' }, 'origin'],
      [{ 'branch.feat.remote': 'fork' }, 'origin'],
      [{}, 'origin'],
    ];
    for (const [settings, to] of cases) {
      const { f, git, at, push } = withFork();
      for (const [key, value] of Object.entries(settings)) git('config', key, value);
      const r = push();
      expect(lineOf(r.stdout, 'PUSH'), r.stdout + r.stderr).toBe(`PUSH: pushed remote=${to} ref=feat head=${f.sha()}`);
      expect([at('origin'), at('fork')]).toEqual(to === 'fork' ? ['', f.sha()] : [f.sha(), '']);
      expect(lineOf(push().stdout, 'PUSH')).toBe(`PUSH: already_pushed remote=${to} ref=feat head=${f.sha()}`);
    }
  });

  test('a push to the fork leaves what the branch pulls from alone', () => {
    const { git, push } = withFork();
    git('config', 'branch.feat.pushRemote', 'fork');
    git('branch', '-q', '--set-upstream-to=origin/main', 'feat');
    expect(push().status).toBe(0);
    expect([git('config', 'branch.feat.remote'), git('config', 'branch.feat.merge')]).toEqual(['origin', 'refs/heads/main']);
  });

  test('a setting that names no remote stops the push without printing its value', () => {
    const { git, at, push } = withFork();
    git('config', 'branch.feat.pushRemote', 'https://someone:hunter2pass@example.test/fork.git');
    const r = push();
    expect([r.status, lineOf(r.stdout, 'PUSH')]).toEqual([3, 'PUSH: failed reason=PUSH_REFUSED']);
    expect(r.stdout).toContain("STOP: branch.feat.pushRemote doesn't name one of this repository's remotes");
    expect(r.stdout + r.stderr).not.toContain('hunter2pass');
    expect([at('origin'), at('fork')]).toEqual(['', '']);
  });

  test('an empty setting, or one git would read as an option, is an error too, never a quiet push to origin', () => {
    const { f, git } = withFork();
    for (const value of ['', '--force', 'Fork']) {
      git('config', 'remote.pushDefault', value);
      expect(pushDestination('feat', args => f.git(...args)), value).toEqual({ error: expect.stringContaining("remote.pushDefault doesn't name one") });
    }
  });
});

describe('the checks before the push read exactly the commits its destination lacks', () => {
  /** A key one commit adds and the next deletes; returns the first. */
  const addAndDropKey = (f: ShipFx) => {
    f.write({ 'k.env': `T=${KEY}\n` }); f.commit('add');
    const bad = f.sha();
    f.write({ 'k.env': 'T=\n' }); f.commit('drop');
    return bad;
  };

  test('a key origin already has still refuses the push to a fork that lacks it', () => {
    const { f, git, at, push } = withFork();
    const bad = addAndDropKey(f);
    git('push', '-q', 'origin', 'feat');
    git('config', 'branch.feat.pushRemote', 'fork');
    const r = push();
    expect(lineOf(r.stdout, 'PUSH'), r.stdout).toBe('PUSH: failed reason=PUSH_REFUSED');
    expect(r.stdout).toContain(bad.slice(0, 12));
    expect(r.stdout).toContain('k.env');
    expect(r.stdout).not.toContain(KEY);
    expect(at('fork')).toBe('');
  });

  test('a commit the fork already has is not read again, though origin lacks it', () => {
    const { f, git, push } = withFork();
    addAndDropKey(f);
    git('push', '-q', 'fork', 'feat');
    f.write({ 'src/c.ts': 'export const c = 3;\n' }); f.commit('more');
    expect(lineOf(push().stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REFUSED');
    git('config', 'branch.feat.pushRemote', 'fork');
    expect(lineOf(push().stdout, 'PUSH')).toBe(`PUSH: pushed remote=fork ref=feat head=${f.sha()}`);
  });

  test('a commit message is compared with the fork too', () => {
    const { f, git, at, push } = withFork();
    git('commit', '-q', '--allow-empty', '-m', `rotate\n\ntoken ${KEY}`);
    git('commit', '-q', '--allow-empty', '-m', 'next');
    git('push', '-q', 'origin', 'feat');
    git('config', 'branch.feat.pushRemote', 'fork');
    const r = push();
    expect(r.stdout, r.stderr).toContain('STOP: a commit message holds a secret');
    expect(r.stdout).not.toContain(KEY);
    expect([at('origin'), at('fork')]).toEqual([f.sha(), '']);
  });

  test('a fork that cannot be asked, and one of two push addresses that lacks the commit, both stop the push', () => {
    const gone = withFork();
    gone.git('config', 'branch.feat.pushRemote', 'fork');
    gone.git('remote', 'set-url', 'fork', path.join(gone.f.root, 'gone.git'));
    const r = gone.push();
    expect(lineOf(r.stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REFUSED');
    expect(r.stdout).toContain("fork couldn't be asked which commits it already has");
    const two = withFork();
    addAndDropKey(two.f);
    two.git('push', '-q', 'fork', 'feat');
    const mirror = path.join(two.f.root, 'mirror.git');
    two.git('init', '-q', '--bare', mirror);
    two.git('push', '-q', mirror, 'main');
    two.git('remote', 'set-url', '--push', 'fork', two.url);
    two.git('remote', 'set-url', '--push', '--add', 'fork', mirror);
    two.git('config', 'branch.feat.pushRemote', 'fork');
    const both = two.push();
    expect(lineOf(both.stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REFUSED');
    expect(both.stdout).toContain('k.env');
    expect(two.at(mirror)).toBe('');
  });

  test("origin's private policy lets sealed files reach origin, never a fork that isn't known to be private", () => {
    const policy = { '.gstack/pregate.json': JSON.stringify({ sealed: { paths: ['heldout/**'], visibility: 'private' } }) + '\n' };
    const toFork = withFork(policy, { 'heldout/answers.json': '{}\n' });
    toFork.git('push', '-q', 'origin', 'feat');
    toFork.git('config', 'branch.feat.pushRemote', 'fork');
    const r = toFork.push();
    expect(lineOf(r.stdout, 'SEALED'), r.stdout).toBe('SEALED: refused');
    expect(toFork.at('fork')).toBe('');
    const toOrigin = withFork(policy, { 'heldout/answers.json': '{}\n' });
    expect(lineOf(toOrigin.push().stdout, 'PUSH')).toStartWith('PUSH: pushed remote=origin ');
  });
});

describe('the pull request of a branch pushed to a fork', () => {
  const create = (f: ShipFx) => {
    const title = path.join(f.root, 'title'), body = path.join(f.root, 'body');
    fs.writeFileSync(title, 'Add b\n');
    fs.writeFileSync(body, 'Adds b.\n');
    f.gh('case "$*" in "repo view --json nameWithOwner,url"*) echo \'{"nameWithOwner":"fx/fx","url":"https://github.com/fx/fx"}\' ;; "repo view "*) echo PUBLIC ;; esac');
    const r = f.run(POST, ['pr-create', '--base', 'main', '--title-file', title, '--body-file', body], { GSTACK_CAPY: '1', GIT_CONFIG_NOSYSTEM: '1' });
    return lineOf(r.stdout, 'HOST_PUBLISH') || r.stdout + r.stderr;
  };

  test("opens against origin's repository and names the fork's branch as the head", () => {
    const { f, git } = withFork();
    git('config', '--unset-all', `url.${f.origin.replaceAll('\\', '/')}.insteadOf`);
    git('remote', 'set-url', 'fork', 'https://github.com/contributor/fx.git');
    expect(create(f)).toContain(' repo=fx/fx base=main head=feat ');
    git('config', 'branch.feat.pushRemote', 'fork');
    expect(create(f)).toContain(' repo=fx/fx base=main head=contributor:feat ');
  });
});
