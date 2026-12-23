/** lib/commit-message-scan.ts: which commits a push publishes, how their messages are read, and what refuses. */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pushUrls, scanPushedMessages, type MessageScan } from '../lib/commit-message-scan';
import { gitEnv } from './helpers/git-env';

const AWS = 'AKIA' + '1234567890ABCDEF';
const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msg-scan-'));
  roots.push(root);
  const work = path.join(root, 'work');
  const git = (args: string[], input?: string) => {
    const r = spawnSync('git', args, { cwd: fs.existsSync(work) ? work : root, encoding: 'utf8', timeout: 30_000, env: gitEnv(), input });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const bare = (name: string) => { const dir = path.join(root, name); git(['init', '-q', '--bare', '-b', 'main', dir]); return dir; };
  const origin = bare('origin.git');
  git(['init', '-q', '-b', 'main', work]);
  git(['config', 'user.email', 't@example.com']);
  git(['config', 'user.name', 'T']);
  git(['remote', 'add', 'origin', origin]);
  const commit = (message: string) => { git(['commit', '-q', '--allow-empty', '--cleanup=verbatim', '-F', '-'], message); return git(['rev-parse', 'HEAD']); };
  const check = (urls = pushUrls(work, 'origin'), remoteSha?: string) => {
    const r = scanPushedMessages(work, { localSha: git(['rev-parse', 'HEAD']), urls, remoteSha });
    if ('error' in r) throw new Error(r.error);
    return r;
  };
  return { root, work, origin, bare, git, commit, check };
}
const named = (r: MessageScan) => r.secrets.map(f => `${f.commit} ${f.line} ${f.id}`);

describe('which commits are read', () => {
  // Value: protects=only what the push destination itself holds is skipped, so a private history can't go out unread; fails_when=a tracking ref excludes a commit the destination lacks;
  //   why_new=tracking refs can be stale or belong to another repository; seam=git ls-remote against local bare repositories; no_claim=hosted remotes
  test('a commit the destination has is skipped; one it lacks is read whatever the tracking refs say', () => {
    const f = fixture();
    const old = f.commit(`Use ${AWS}`);
    f.git(['push', '-q', 'origin', 'main']);
    f.commit('Later');
    expect(named(f.check())).toEqual([]);

    const other = f.bare('public.git');
    f.git(['config', 'remote.origin.pushurl', other]);
    expect(named(f.check())).toEqual([`${old} 1 aws.access_key`]);
    expect(f.check().fix).toStartWith('run git fetch and try again');
    expect(named(f.check([f.origin, other]))).toEqual([`${old} 1 aws.access_key`]);
    expect(named(f.check([other], old))).toEqual([]);

    f.git(['config', '--unset', 'remote.origin.pushurl']);
    f.git(['push', '-q', 'origin', 'main:gone']);
    f.git(['config', 'remote.origin.url', f.bare('renamed.git')]);
    expect(named(f.check())).toEqual([`${old} 1 aws.access_key`]);
    expect(named(f.check([path.join(f.root, 'missing.git')]))).toEqual([`${old} 1 aws.access_key`]);
  });

  // Value: protects=a replace ref or a NUL byte can't hide a message that git push still sends; fails_when=either commit reads as clean; why_new=git log follows replace refs and stops at NUL; seam=raw commit objects; no_claim=commits git itself refuses
  test('a commit hidden by a replace ref and text after a NUL byte are read', () => {
    const f = fixture();
    const hidden = f.commit(`Use ${AWS}`);
    const tip = f.commit('Later');
    f.git(['replace', '--graft', tip]);
    expect(named(f.check())).toEqual([`${hidden} 1 aws.access_key`]);
    const raw = f.git(['cat-file', 'commit', 'HEAD']);
    const nul = f.git(['hash-object', '-t', 'commit', '-w', '--stdin', '--literally'], `${raw}\n\0\nUse ${AWS}\n`);
    f.git(['push', '-q', 'origin', 'main']);
    const r = scanPushedMessages(f.work, { localSha: nul, urls: pushUrls(f.work, 'origin') }) as MessageScan;
    expect(r.secrets.map(x => x.commit)).toEqual([nul]);
  });
});

describe('what refuses', () => {
  // Value: protects=a real credential refuses while a subject such as "auth: centralize logic" only warns; fails_when=ordinary conventional-commit subjects stop a push, or a named secret with a real value passes;
  //   why_new=env.kv reads "auth: <word>" as a secret named auth; seam=the real scanner; no_claim=a password made only of ordinary words
  test('plain words after auth: or token: only warn; a secret-looking value refuses', () => {
    const f = fixture();
    for (const subject of ['auth: authentication middleware', 'auth: centralize logic', 'auth: rate-limiting on login', 'token: revocation endpoint', 'session: GoogleAuthProvider, again']) {
      f.commit(subject);
      expect(named(f.check()), subject).toEqual([]);
    }
    expect(f.check().other.length).toBeGreaterThan(0);
    const bad = f.commit('Rotate\n\nadmin_password: ' + 'hV7q' + 'Zp2Lw9Xt');
    expect(named(f.check())).toEqual([`${bad} 3 env.kv`]);
  });

  // Value: protects=the reword advice works on the commit it names; fails_when=a root commit is told to rebase onto a parent it lacks; why_new=<root>^ is not a revision; seam=git rebase; no_claim=merge-heavy histories
  test('the advice fits the newest, an older and the root commit', () => {
    const f = fixture();
    const root = f.commit(`Use ${AWS}`);
    expect(f.check().fix).toBe('reword it with git commit --amend');
    f.commit('Later');
    expect(f.check().fix).toBe('reword it with git rebase -i --rebase-merges --root, marking each named commit "reword"');
    f.git(['push', '-q', 'origin', `${root}:refs/heads/main`]);
    const older = f.commit(`Again ${AWS}`);
    f.commit('Last');
    expect(f.check().fix).toBe(`reword it with git rebase -i --rebase-merges ${older.slice(0, 12)}^, marking each named commit "reword"`);
  });
});
