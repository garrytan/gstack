/**
 * bin/gstack-base-branch: which branch a skill treats as the base, and where the repo is hosted.
 * Runs the real command against stub gh/glab that log their argv.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runScriptSync } from '../lib/script-invocation';

const BIN = path.resolve(import.meta.dir, '..', 'bin', 'gstack-base-branch');
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

/** A repo on branch `work` with the given origin, and stub CLIs whose bodies are sh. */
function repo(o: { origin?: string; gh?: string; glab?: string; originMaster?: boolean }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'base-branch-')));
  roots.push(root);
  const cwd = path.join(root, 'repo'), stubs = path.join(root, 'stubs'), log = path.join(root, 'calls.log');
  fs.mkdirSync(stubs);
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', timeout: 10_000 });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };
  fs.mkdirSync(cwd);
  git('init', '-q', '-b', 'work');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  if (o.originMaster) git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  git('commit', '-q', '--allow-empty', '-m', 'work');
  if (o.origin) git('remote', 'add', 'origin', o.origin);
  for (const name of ['gh', 'glab'] as const) {
    fs.writeFileSync(path.join(stubs, name), `#!/bin/sh\necho "${name} $*" >> '${log}'\n${o[name] ?? 'exit 1'}\n`, { mode: 0o755 });
  }
  return {
    run(env: Record<string, string> = {}, args: string[] = []) {
      const r = runScriptSync(BIN, args, { cwd, encoding: 'utf8', timeout: 30_000, env: { ...process.env, GSTACK_OFFLINE: '0', PATH: `${stubs}${path.delimiter}${process.env.PATH}`, ...env } });
      return { status: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
    },
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []),
  };
}
const answer = (platform: string, branch: string) => `PLATFORM: ${platform}\nBASE_BRANCH: ${branch}\n`;

describe.skipIf(process.platform === 'win32')('gstack-base-branch', () => {
  test('GitHub: the open PR target wins over the repository default', () => {
    const r = repo({ origin: 'https://github.com/o/r.git', gh: 'case "$1" in pr) echo release ;; repo) echo main ;; esac' }).run();
    expect(r).toEqual({ status: 0, out: answer('GitHub', 'release'), err: '' });
  });

  test('GitHub: with no PR it is the repository default', () => {
    const r = repo({ origin: 'git@github.com:o/r.git', gh: 'case "$1" in repo) echo trunk ;; *) echo "no pull requests found" >&2; exit 1 ;; esac' }).run();
    expect(r.out).toBe(answer('GitHub', 'trunk'));
  });

  test('GitLab: the MR target, then the project default', () => {
    const origin = 'https://gitlab.com/o/r.git';
    const mr = repo({ origin, glab: `case "$1" in mr) echo '{"target_branch":"stable"}' ;; repo) echo '{"default_branch":"develop"}' ;; esac` });
    expect(mr.run().out).toBe(answer('GitLab', 'stable'));
    expect(mr.calls().some(call => call.startsWith('gh '))).toBe(false);
    expect(repo({ origin, glab: `case "$1" in repo) echo '{"default_branch":"develop"}' ;; *) exit 1 ;; esac` }).run().out).toBe(answer('GitLab', 'develop'));
    // A CLI that prints something other than JSON is no answer, never a branch name.
    expect(repo({ origin, glab: 'echo "not logged in"' }).run().out).toBe(answer('GitLab', 'main'));
  });

  test('a company host is recognised by whichever CLI is signed in', () => {
    const origin = 'https://git.example.com/o/r.git';
    expect(repo({ origin, gh: 'case "$1" in auth) exit 0 ;; pr) echo release ;; esac' }).run().out).toBe(answer('GitHub', 'release'));
    expect(repo({ origin, glab: `case "$1" in auth) exit 0 ;; mr) echo '{"target_branch":"stable"}' ;; esac` }).run().out).toBe(answer('GitLab', 'stable'));
  });

  test('a url.insteadOf rewrite does not hide the host, in either direction', () => {
    const config = (key: string, value: string) => ({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: key, GIT_CONFIG_VALUE_0: value });
    expect(repo({ origin: 'https://github.com/o/r.git' }).run(config('url.http://127.0.0.1:1/proxy/.insteadOf', 'https://github.com/')).out).toBe(answer('GitHub', 'main'));
    expect(repo({ origin: 'work:o/r.git' }).run(config('url.git@gitlab.com:.insteadOf', 'work:')).out).toBe(answer('GitLab', 'main'));
  });

  test('when no CLI answers, git decides; with nothing to go on it is main', () => {
    expect(repo({ origin: 'https://github.com/o/r.git', originMaster: true }).run().out).toBe(answer('GitHub', 'master'));
    expect(repo({}).run().out).toBe(answer('unknown', 'main'));
  });

  test('offline it never starts gh or glab', () => {
    const r = repo({ origin: 'https://github.com/o/r.git', originMaster: true, gh: 'echo release' });
    expect(r.run({ GSTACK_OFFLINE: '1' }).out).toBe(answer('GitHub', 'master'));
    expect(r.calls()).toEqual([]);
  });

  test('--help is the only argument', () => {
    const r = repo({});
    expect(r.run({}, ['--help']).status).toBe(0);
    expect(r.run({}, ['main']).status).toBe(2);
  });
});
