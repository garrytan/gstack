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

  // Value: protects=a private mirror's history can't vouch for the public push destination; fails_when=insteadOf swaps the already rewritten push URL for the mirror and its commits are skipped;
  //   why_new=git rewrites a URL once per command, so asking about a resolved URL rewrites it twice; seam=chained pushInsteadOf and insteadOf; no_claim=rules added between the scan and the push
  test('a push URL that insteadOf would send to a mirror is not asked what it has', () => {
    const f = fixture();
    const old = f.commit(`Use ${AWS}`);
    f.git(['push', '-q', 'origin', 'main']);
    const published = f.bare('public.git');
    f.git(['config', 'remote.origin.url', 'team:public.git']);
    f.git(['config', `url.${f.root}${path.sep}.pushInsteadOf`, 'team:']);
    f.git(['config', `url.${f.origin}.insteadOf`, published]);
    expect(pushUrls(f.work, 'origin')).toEqual([published]);
    expect(named(f.check())).toEqual([`${old} 1 aws.access_key`]);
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
  // Value: protects=a value with a digit and every provider key refuse, while subjects such as "auth: centralize logic" only warn; fails_when=ordinary subjects stop a push, or a letters-only word hides a real secret later on its line;
  //   why_new=env.kv reads "auth: <word>" as a secret named auth and stops there; seam=the real scanner; no_claim=a letters-only value after a colon with other words on its line, or in a subject, which warns
  test('ordinary words after a name warn; an assigned or lone letters-only value and one with a digit refuse, even later on the same line', () => {
    const f = fixture();
    const letters = 'qzwkvhtr' + 'mplxgbnd';
    for (const message of ['auth: authentication middleware', 'auth: centralize logic: part two', 'auth: reauthentication', 'auth: sign-in/sign-out flow', 'auth: centralize logic, see https://example.com/pull/123 (#123)', 'session: GoogleAuthProvider, again', 'Rotate\n\ntoken: revocation endpoint', 'password: reauthentication', 'Rotate\n\npassword: requirements for administrators']) {
      const quiet = f.commit(message);
      expect(named(f.check()), message).toEqual([]);
      expect(f.check().other.map(x => `${x.commit} ${x.id}`), message).toContain(`${quiet} env.kv`);
    }
    f.git(['push', '-q', 'origin', 'main']);
    const value = 'hV7q' + 'Zp2Lw9Xt';
    for (const [message, line, id] of [[`Rotate\n\nadmin_password: ${value}`, 3, 'env.kv'], [`token: ${value} for staging`, 1, 'env.kv'], [`auth: rotate ${AWS}`, 1, 'aws.access_key'],
      [`ADMIN_PASSWORD=${letters}`, 1, 'env.kv'], [`Set it up\n\nexport API_TOKEN="${letters}" for staging`, 3, 'env.kv'], [`Set it up\n\nadmin_password: ${letters}`, 3, 'env.kv'], [`password = '${letters}'`, 1, 'env.kv'], [`password = =${letters}`, 1, 'env.kv'],
      [`Set it up\n\npassword: ":${letters}"`, 3, 'env.kv'], [`Set it up\n\npassword: :${letters}`, 3, 'env.kv'],
      ...[`auth: centralize password=${letters}`, `password: production DB_PASSWORD="${letters}"`, `DB_PASSWORD=&quot;${letters}&quot;`, `DB_PASSWORD\uff1d${letters}`, `Set it up\n\npassword\u200b: ${letters}\u200b`,
        `DB_PASSWORD\u2a75${letters}`, `auth: centralize https://example.com?sortKey=asc&api_key=${letters}&mode=example`, `auth: centralize cookie=placeholder;session=${letters}`,
        `auth: centralize "DB_PASSWORD"="${letters}"`, `auth: centralize DB_PASSWORD={${letters}}`]
        .map(text => [text, text.split('\n').length, 'env.kv'] as const),
      ...['update config/secret=', 'centralize config/secret=', 'centralize password: ', 'centralize secret=', 'centralize password: documentation secret='].map(rest => [`auth: ${rest}${value}`, 1, 'env.kv'] as const),
      ...[`API_TOKEN="${letters}" DB_PASSWORD="${value}" bun run x`, `password: "${letters}" + "${value}"`, `password: "${letters.slice(0, 7)}" + "4" + '92'`, `password = documentation + "${value}"`, `password: ${letters}"${value}`, `password: "documentation of ${value}"`, `secret: (${letters}),password: ${value}`, `auth: centralize the staging password: ${value}`]
        .map(text => [text, 1, 'env.kv'] as const)] as const) {
      const bad = f.commit(message);
      expect([...new Set(named(f.check()))], message.replace(value, '<value>')).toEqual([`${bad} ${line} ${id}`]);
      f.git(['push', '-q', 'origin', 'main']);
    }
  });

  // Value: protects=the reword advice works on the commit it names; fails_when=a root commit is told to rebase onto a parent it lacks; why_new=<root>^ is not a revision; seam=git rebase; no_claim=merge-heavy histories
  test('a value assigned with = refuses wherever it stands, also with = in it or written with entities; a tool\'s own trailer passes', () => {
    const f = fixture();
    const letters = 'qzwkvhtr' + 'mplxgbnd', value = 'hV7q' + 'Zp2Lw9Xt';
    f.commit(`Rotate the key\n\nCopilot-Session: ${'0f8e2c1a-9b7d-4e63-' + '8a52-c4d1e0f9b3a7'}`);
    expect(named(f.check())).toEqual([]);
    f.git(['push', '-q', 'origin', 'main']);
    for (const text of [`Rotate DB_PASSWORD=${letters}`, `Run it with --password=${value} (once)`, `auth: centralize API_KEY=${letters}==`, `auth: centralize DB_PASSWORD="${letters.slice(0, 8)}=${letters.slice(8)}"`,
      `DB_PASSWORD=&amp;quot;${letters}&amp;quot;`, `Use DB_PASSWORD=&amp;quot;${letters}&amp;quot;`, `DB_PASSWORD=&l\u200bt;${value}&g\u200bt;`, `Use DB_PASSWORD=&l\u200bt;${letters}&g\u200bt;`, `Use DB_PASSWORD=&amp;lt;${value}&amp;gt;`, `password\u2a74${letters}`, `Use password\u2a74${letters}`, `Rotate DB_PASSWORD=h${'\u200b'.repeat(400)}${value}`, `Rotate\n\npassword \u2a75${letters}`, `Rotate DB_PASSWORD=${letters.slice(0, 4)}&amp;quot;${letters.slice(4)}`, `auth: centralize API_KEY=${letters}==&mode=example`, `See https://example.com/?page=2&api_key=${letters}`,
      `Rotate DB_PASSWORD=${letters.slice(0, 5)}&${letters.slice(5)}=`]) {
      const bad = f.commit(text);
      expect(named(f.check()), text).toEqual([`${bad} ${text.split('\n').length} env.kv`]);
      f.git(['reset', '-q', '--hard', 'HEAD^']);
    }
  });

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
