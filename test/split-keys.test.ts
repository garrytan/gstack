/**
 * A key whose marking text is on a line another commit added, or on one that was already there. Both checks read the whole
 * file at each commit; a key on a line nobody touched never stops a push.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { commitAdditions } from '../lib/commit-additions';
import { splitKeys } from '../lib/split-keys';
import { gitEnv } from './helpers/git-env';

setDefaultTimeout(120_000);

const BIN = path.resolve(import.meta.dir, '..', 'bin');
/** Made up, and put together here so this file never holds a key-shaped line. */
const AWS = ['hV7qZp2Lw9Xt', 'B3nK8mRy5Tc1', 'Js6Fd4Gh0Pa', 'uEoQz'].join('');
const NAME = ['aws', 'secret', 'access', 'key'].join('_');
const HEX = ['9f86d081884c7d65', '9a2feaa0c55ad015'].join('');
const SID = `AC${'5d41402abc4b2a76b9719d911017c592'}`;
const edge = (which: string) => `-----${which} ${['PRIVATE', 'KEY'].join(' ')}-----`;
const pem = (...body: string[]) => [edge('BEGIN'), ...body, edge('END'), ''].join('\n');
const SAMPLE = 'your key goes here';
const BODY = ['MIIEvQ7dXp2Lw9XtB3nK8mRy5Tc1Js6Fd4Gh0PauEoQzMIIEvQ7dXp2Lw9XtB3nK', 'q8Zr3Wv6Yt1Ks9Mj4Nb7Xc2Lp5Oi0Ue8Rh3Gd6Fa1Sq9Zw4Ex7Cr2Vt5By0Nu8M'];
const OLD = ['A4tG9sLq2Xe7Vb1Nz6Mk3Jh8Pw5Ro0Yu4Ti9Df2Ca7Sg1Hl6Kj3Zx8Qv5Bn0Wm4E'];

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

type Files = Record<string, string | Buffer | null>;
function repo(base: Files) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'split-keys-')));
  roots.push(root);
  const dir = path.join(root, 'work');
  const origin = path.join(root, 'origin.git');
  fs.mkdirSync(dir);
  const env = gitEnv({ HOME: root, GSTACK_STATE_ROOT: path.join(root, 'state'), GSTACK_HOME: path.join(root, 'state'), GSTACK_REDACT_PREPUSH: undefined });
  const run = (cmd: string, args: string[], input = '') => spawnSync(cmd, args, { cwd: dir, encoding: 'utf8', env, input, timeout: 60_000 });
  const git = (...args: string[]) => { const r = run('git', args); if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`); return r.stdout.trim(); };
  const commit = (files: Files, message = 'change') => {
    for (const [name, text] of Object.entries(files)) {
      if (text === null) { fs.rmSync(path.join(dir, name)); continue; }
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    }
    git('add', '-A');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'fixture@example.test');
  git('config', 'user.name', 'Fixture');
  commit({ README: 'base\n', ...base }, 'base');
  git('init', '-q', '--bare', origin);
  git('remote', 'add', 'origin', origin);
  git('push', '-q', 'origin', 'main');
  git('checkout', '-qb', 'feat');
  const hook = (refs = `refs/heads/feat ${git('rev-parse', 'HEAD')} refs/heads/feat ${'0'.repeat(40)}\n`) => {
    const r = run(path.join(BIN, 'gstack-redact-prepush'), ['origin', origin], refs);
    return { refused: r.status !== 0, text: r.stderr };
  };
  const pregate = () => {
    const r = run(path.join(BIN, 'gstack-pregate'), ['--base', 'main', '--only', 'secrets', '--json']);
    const check = JSON.parse(r.stdout).checks.find((c: { id: string }) => c.id === 'secrets');
    return { refused: !['pass', 'warn'].includes(check.status), text: [check.detail, ...(check.lines ?? []), check.fix ?? ''].join('\n') };
  };
  return { dir, git, commit, hook, both: () => [['hook', hook()], ['pregate', pregate()]] as const };
}
type Repo = ReturnType<typeof repo>;

function refuses(r: Repo, commit: string, file: string): void {
  for (const [name, found] of r.both()) {
    expect(found, name).toMatchObject({ refused: true });
    expect(found.text, name).toContain(commit.slice(0, 12));
    expect(found.text, name).toContain(file);
    for (const secret of [AWS, HEX, ...BODY]) expect(found.text, name).not.toContain(secret);
  }
}
function passes(r: Repo): void {
  for (const [name, found] of r.both()) expect(found, name).toMatchObject({ refused: false });
}

describe('a key and the text that marks it, on lines different commits added', () => {
  test('the name first, then the value, then neither: the commit with the value is named', () => {
    const r = repo({});
    r.commit({ 'deploy.txt': `region = x\n${NAME} =\n` });
    const bad = r.commit({ 'deploy.txt': `region = x\n${NAME} =\n  ${AWS}\n` });
    r.commit({ 'deploy.txt': 'region = x\n' });
    refuses(r, bad, 'deploy.txt');
  });

  test('the value first, then its name, under a new file name, still in the final files', () => {
    const r = repo({});
    const bad = r.commit({ 'notes.txt': `one\n${AWS}\n` });
    r.commit({ 'notes.txt': null, 'deploy.py': `one\n# ${NAME}\n${AWS}\n` });
    refuses(r, bad, 'notes.txt');
  });

  test('deleting the lines between them is what joins them', () => {
    const between = Array.from({ length: 40 }, (_, i) => `an ordinary line ${i}\n`).join('');
    const r = repo({ 'deploy.txt': `${NAME}\n${between}` });
    const bad = r.commit({ 'deploy.txt': `${NAME}\n${between}${AWS}\n` });
    r.commit({ 'deploy.txt': `${NAME}\n${AWS}\n` });
    refuses(r, bad, 'deploy.txt');
  });

  test('a merge joins a name from the base branch with a value from this one', () => {
    const middle = 'a\nb\nc\nd\n';
    const r = repo({ 'deploy.txt': `top\n${middle}end\n` });
    const bad = r.commit({ 'deploy.txt': `top\n${middle}${AWS}\n` });
    r.git('checkout', '-q', 'main');
    r.commit({ 'deploy.txt': `${NAME}\n${middle}end\n` });
    r.git('push', '-q', 'origin', 'main');
    r.git('checkout', '-q', 'feat');
    r.git('merge', '-q', '--no-edit', 'main');
    refuses(r, bad, 'deploy.txt');
  });

  test('a token under an account ID that was already there', () => {
    const r = repo({ 'sms.txt': `sid ${SID}\ntoken\n` });
    refuses(r, r.commit({ 'sms.txt': `sid ${SID}\ntoken ${HEX}\n` }), 'sms.txt');
  });
});

describe('a private key put under a BEGIN line that was already there', () => {
  for (const [what, base, real] of [
    ['a key file', pem(SAMPLE), pem(...BODY)],
    ['without an END line', `${edge('BEGIN')}\n`, `${edge('BEGIN')}\n${BODY.join('\n')}\n`],
    ['string literals in code', `const k = '${edge('BEGIN')}\\n' +\n  '';\n`, `const k = '${edge('BEGIN')}\\n' +\n${BODY.map(l => `  '${l}\\n' +`).join('\n')}\n  '';\n`],
    ['a UTF-16 file', Buffer.from(pem(SAMPLE), 'utf16le'), Buffer.from(pem(...BODY), 'utf16le')],
  ] as const) test(`${what}: refused in the final files, and when a later commit takes it out`, () => {
    const r = repo({ 'server.txt': base });
    const bad = r.commit({ 'server.txt': real });
    refuses(r, bad, 'server.txt');
    r.commit({ 'server.txt': base });
    refuses(r, bad, 'server.txt');
  });
});

test('old keys on lines nobody touched, and ordinary lines beside old names, pass', () => {
  const action = (sha: string) => `    - uses: aws-actions/configure@${sha}\n      with:\n        aws-secret-access-key: from-the-vault\n`;
  const old = `${NAME}\n${AWS}\nnote\n`;
  const r = repo({ 'old.txt': old, 'old.key': `${pem(...OLD)}note\n`, 'ci.yml': action('a1'.repeat(20)), 'sample.key': pem(SAMPLE) });
  r.commit({ 'old.txt': old.replace('note', 'another note'), 'old.key': `# used in tests\n${pem(...OLD)}another note\n` });
  r.commit({ 'ci.yml': action('b2'.repeat(20)), 'sample.key': pem('replace this line with your own key') });
  r.commit({ 'old.txt': null, 'old.key': null });
  passes(r);
});

test('a copy of a line that stood marked in the file before the push passes, the same line with another value does not', () => {
  const far = Array.from({ length: 40 }, (_, i) => `an ordinary line ${i}\n`).join('');
  const old = `sid ${SID}\ntoken ${HEX}\n${far}`;
  const r = repo({ 'sms.txt': old });
  r.commit({ 'sms.txt': `${old}token ${HEX}\n` });
  passes(r);
  refuses(r, r.commit({ 'sms.txt': `sid ${SID}\ntoken ${HEX}\ntoken ${[...HEX].reverse().join('')}\n${far}` }), 'sms.txt');
});

test('a value nobody touched passes when a mark is put beside it, or lines between them go, and it is copied far away', () => {
  const far = 'an ordinary line\n'.repeat(60);
  const line = `token ${HEX}\n`;
  const joined = repo({ 'sms.txt': `sid ${SID}\n${far}${line}${far}` });
  joined.commit({ 'sms.txt': `sid ${SID}\n${line}${far}${line}` });
  passes(joined);
  const above = repo({ 'sms.txt': `${line}${far}`, 'a\nb.txt': `sid ${SID}\n${line}${far}` });
  above.commit({ 'sms.txt': `sid ${SID}\n${line}${far}`, 'other.txt': line, 'a\nb.txt': `sid ${SID}\n${line}${far}${line}` });
  passes(above);
});

test('a marked line in an allowed test file does not mark the same line in another file', () => {
  const r = repo({});
  const canary = `Bearer ${['test', 'canary', '1234567890'].join('_')}`;
  r.commit({ 'test/auth.test.ts': `// Authorization\n// ${canary}\n`, 'docs/example.md': `${canary}\n` });
  passes(r);
});

test('a hundred small files with one token line are read quickly', () => {
  const names = Array.from({ length: 100 }, (_, i) => i);
  const r = repo(Object.fromEntries(names.map(i => [`f${i}.txt`, 'x\n'])));
  r.commit(Object.fromEntries(names.map(i => [`f${i}.txt`, `sid AC${String(i).padStart(32, 'ab12')}\ntoken ${HEX}\n`])));
  const started = performance.now();
  for (const [name, found] of r.both()) expect(found, name).toMatchObject({ refused: true });
  expect(performance.now() - started).toBeLessThan(60_000);
});

test('a marked line taken out and put back, repeated beside itself or written another way, passes', () => {
  const old = `sid ${SID}\ntoken ${HEX}\nend\n`;
  const r = repo({ 'sms.txt': old });
  r.commit({ 'sms.txt': `sid ${SID}\nend\n` });
  r.commit({ 'sms.txt': old });
  passes(r);
  r.commit({ 'sms.txt': `sid ${SID}\ntoken ${HEX}\ntoken ${HEX}\nend\n` });
  passes(r);
  r.commit({ 'sms.txt': `sid ${SID}\n    - the token is ${HEX},\nend\n` });
  passes(r);
});

test('an old sample laid out another way passes, and a new key laid out that way is refused', () => {
  const bearer = (space: string, key: string) => `Authorization\nBearer${space}${key}\n`;
  const comment = (space: string, key: string) => `// ${edge('BEGIN')}\n//${space}${key}\n`;
  const [first, second] = BODY as [string, string];
  const r = repo({ 'auth.txt': bearer(' ', AWS), 'key.ts': comment(' ', first) });
  r.commit({ 'auth.txt': bearer('  ', AWS), 'key.ts': comment('', first) });
  passes(r);
  refuses(r, r.commit({ 'key.ts': comment('', second) }), 'key.ts');
});

test('only the value beside the mark is named, not another one further along its line', () => {
  const r = repo({ 'sms.txt': `sid ${SID}\n` });
  const bad = r.commit({ 'sms.txt': `sid ${SID}\n${HEX} ${'- '.repeat(300)}${[...HEX].reverse().join('')}\n` });
  refuses(r, bad, 'sms.txt');
  const run = { cwd: r.dir, timeout: 60_000 };
  const [entry, ...more] = splitKeys([bad], [bad], commitAdditions([bad], run), text => [text], run);
  expect(more).toHaveLength(0);
  expect(entry).toMatchObject({ commit: bad, file: 'sms.txt', only: 'twilio.auth_token', lines: [2, 2, 2] });
  expect(entry!.text).toContain(HEX);
  expect(entry!.text).not.toContain([...HEX].reverse().join(''));
});

test('a commit listed in blame.ignoreRevsFile still added its lines, and a missing list stops nothing', () => {
  const r = repo({ 'deploy.txt': `${NAME} =\nnone\n` });
  const bad = r.commit({ 'deploy.txt': `${NAME} =\n${AWS}\n` });
  r.commit({ '.ignore-revs': `${bad}\n` });
  r.git('config', 'blame.ignoreRevsFile', '.ignore-revs');
  refuses(r, bad, 'deploy.txt');
  r.git('config', 'blame.ignoreRevsFile', 'no-such-file');
  refuses(r, bad, 'deploy.txt');
});

test('a line that repeats several values that stood beside a mark passes', () => {
  const other = [...HEX].reverse().join('');
  const line = `token ${HEX} ${'- '.repeat(100)}${other}\n`;
  const r = repo({ 'sms.txt': `sid ${SID}\n${line}sid ${SID}\n` });
  r.commit({ 'sms.txt': `sid ${SID}\n${line}${line}sid ${SID}\n` });
  passes(r);
});

test('text that looks like a hunk header after a carriage return changes nothing', () => {
  const r = repo({ 'deploy.txt': `top\n${NAME} =\nend\n` });
  refuses(r, r.commit({ 'deploy.txt': `top\r@@ -1,1 +0,0 @@\n${NAME} =\n${AWS}\nend\r@@ -1,1 +0,0 @@\n` }), 'deploy.txt');
});

test('a second value on a line is named when only an earlier version of the file has a mark beside it', () => {
  const real = [...HEX].reverse().join('');
  const line = `token ${HEX} ${'- '.repeat(400)}${real}\n`;
  const r = repo({ 'sms.txt': `sid ${SID}\nend\n` });
  const bad = r.commit({ 'sms.txt': `sid ${SID}\n${line}end\n` });
  const second = r.commit({ 'sms.txt': `sid ${SID}\n${line}sid ${SID}\nend\n` });
  const third = r.commit({ 'sms.txt': `sid ${SID}\n${line}end\n` });
  const run = { cwd: r.dir, timeout: 60_000 };
  const commits = [third, second, bad];
  const found = splitKeys(commits, commits, commitAdditions(commits, run), text => [text], run);
  expect(found.map(f => f.commit)).toEqual([bad]);
  expect(found[0]!.text).toContain(HEX);
  expect(found[0]!.text).toContain(real);
});

test('two branches pushed at once: the value and a rename on one, the name on the other', () => {
  const middle = Array.from({ length: 12 }, (_, i) => `line ${i}\n`).join('');
  const r = repo({ 'a.txt': `top\n${middle}` });
  const bad = r.commit({ 'a.txt': `top\n${AWS}\n${middle}` });
  r.commit({ 'a.txt': null, 'b.txt': `top\n${AWS}\n${middle}` });
  const one = r.git('rev-parse', 'HEAD');
  r.commit({ 'b.txt': `${NAME}\n${AWS}\n${middle}` });
  r.commit({ 'b.txt': middle });
  const none = '0'.repeat(40);
  const found = r.hook(`refs/heads/one ${one} refs/heads/one ${none}\nrefs/heads/feat ${r.git('rev-parse', 'HEAD')} refs/heads/feat ${none}\n`);
  expect(found).toMatchObject({ refused: true });
  expect(found.text).toContain(bad.slice(0, 12));
});

test('a file in the place of a submodule is read like a new one', () => {
  const r = repo({ 'x.txt': 'x\n' });
  r.git('update-index', '--add', '--cacheinfo', `160000,${r.git('rev-parse', 'HEAD')},sub`);
  r.git('commit', '-qm', 'submodule');
  r.git('push', '-q', 'origin', 'HEAD:main');
  r.git('branch', '-f', 'main');
  const canary = `Bearer ${['test', 'canary', '1234567890'].join('_')}`;
  fs.rmSync(path.join(r.dir, 'sub'), { recursive: true, force: true });
  r.commit({ sub: `Authorization\n${canary}\n` });
  const mark = (extra: string) => r.commit({ sub: `Authorization\n${canary}\n${extra}` });
  mark('more\n');
  for (const [name, found] of r.both()) expect(found.text, name).not.toMatch(/did not finish|fatal|usage/);
});

test('that copy also passes after a revert, a rename or a mode change in the same push', () => {
  const old = `sid ${SID}\ntoken ${HEX}\n${'an ordinary line\n'.repeat(60)}`;
  const start = () => repo({ 'sms.txt': old });
  const reverted = start();
  reverted.commit({ 'sms.txt': `${old}token ${HEX}\n` });
  reverted.commit({ 'sms.txt': old });
  passes(reverted);
  const later = start();
  later.commit({ README: 'other\n' });
  later.commit({ 'sms.txt': `${old}token ${HEX}\n` });
  later.commit({ 'sms.txt': old });
  passes(later);
  const renamed = start();
  renamed.commit({ 'sms.txt': null, 'moved.txt': old, 'other.txt': `token ${HEX}\n` });
  passes(renamed);
  const mode = start();
  mode.git('update-index', '--chmod=+x', 'sms.txt');
  mode.git('commit', '-qm', 'mode');
  mode.git('reset', '-q', '--hard');
  mode.commit({ 'sms.txt': `${old}token ${HEX}\n` });
  passes(mode);
  mode.commit({ 'sms.txt': null, 'moved.txt': old, 'other.txt': `token ${HEX}\n` });
  passes(mode);
  const twin = repo({ 'sms.txt': old, 'z.txt': `${old}last\n` });
  twin.commit({ 'z.txt': old, 'sms.txt': `${old}token ${HEX}\n` });
  passes(twin);
});

test('a key added and marked in the push stays refused through a later rename and a revert', () => {
  const r = repo({ 'deploy.txt': `${NAME} =\n` });
  const bad = r.commit({ 'deploy.txt': `${NAME} =\n${AWS}\n` });
  r.commit({ 'deploy.txt': null, 'moved.txt': `${NAME} =\n${AWS}\n` });
  r.commit({ 'moved.txt': null, 'deploy.txt': `${NAME} =\n` });
  refuses(r, bad, 'deploy.txt');
});

test('long runs of slashes, dashes, stars and plus signs are read quickly', () => {
  const r = repo({ 'x.js': `${edge('BEGIN')}\n` });
  const tail = 'Aa1 x\n';
  r.commit({ 'x.js': `${edge('BEGIN')}\n${['/', '-', '*', '+', '/*', '+"', 'aA1/'].map(run => run.repeat(20_000) + tail).join('')}` });
  const started = performance.now();
  r.both();
  expect(performance.now() - started).toBeLessThan(10_000);
});

test('a great many equal or marked key lines are read quickly', () => {
  const r = repo({ 'same.txt': 'x\n', 'marks.txt': 'x\n' });
  const line = (i: number) => `${String(i).padStart(6, 'aB3')}${BODY[0]!.slice(6)}`;
  r.commit({ 'same.txt': `${edge('BEGIN')}\n${`${BODY[0]}\n`.repeat(3_000)}`, 'marks.txt': `${edge('BEGIN').repeat(3_000)}\n${Array.from({ length: 3_000 }, (_, i) => `${line(i)}\n`).join('')}` });
  const started = performance.now();
  for (const [name, found] of r.both()) expect(found, name).toMatchObject({ refused: true });
  expect(performance.now() - started).toBeLessThan(20_000);
});

test('a line with a great many marks is read once', () => {
  const doc = (extra: string) => JSON.stringify({ sample: 'Bearer YOUR_ACCESS_TOKEN_GOES_HERE', uses: Array.from({ length: 1_500 }, (_, i) => ({ in: 'header', name: 'Authorization', id: i })), extra }) + '\n';
  const r = repo({ 'api.json': doc('a') });
  r.commit({ 'api.json': doc('b') });
  const started = performance.now();
  r.both();
  expect(performance.now() - started).toBeLessThan(10_000);
});

test('a long file with a mark on every line takes about as long as one without, however many commits change it', () => {
  const time = (word: string) => {
    const lines = Array.from({ length: 20_000 }, (_, i) => `route ${i}: the ${word} header is needed for this one`);
    const r = repo({ 'api.md': `${lines.join('\n')}\n` });
    for (let i = 0; i < 40; i++) {
      lines.splice(i * 397, 0, `curl -H "x: Bearer ${HEX.slice(i % 16)}${HEX.slice(0, i % 16)}${i}"`);
      r.commit({ 'api.md': `${lines.join('\n')}\n` });
    }
    return Math.min(...[1, 2].map(() => {
      const started = performance.now();
      expect(r.hook()).toMatchObject({ refused: false });
      return performance.now() - started;
    }));
  };
  expect(time('authorization') / time('something')).toBeLessThan(5);
});

describe('the whole file is read the way the scanner reads it', () => {
  test('a merge that joins the lines under a new file name', () => {
    const middle = Array.from({ length: 12 }, (_, i) => `line ${i}\n`).join('');
    const r = repo({ 'a.txt': `top\n${middle}` });
    const bad = r.commit({ 'a.txt': `top\n${AWS}\n${middle}` });
    r.git('checkout', '-q', 'main');
    r.commit({ 'a.txt': null, 'b.txt': `${NAME}\ntop\n${middle}` });
    r.git('push', '-q', 'origin', 'main');
    r.git('checkout', '-q', 'feat');
    r.git('merge', '-q', '--no-edit', 'main');
    refuses(r, bad, 'a.txt');
  });

  test('a private key with invisible characters, in comments, or joined with a leading +', () => {
    for (const shape of [(l: string) => `${l.slice(0, 9)}\u200b${l.slice(9)}`, (l: string) => `// ${l}`, (l: string) => `  + "${l}\\n"`]) {
      const r = repo({ 'server.txt': `${edge('BEGIN')}\n` });
      refuses(r, r.commit({ 'server.txt': `${edge('BEGIN')}\n${BODY.map(shape).join('\n')}\n` }), 'server.txt');
    }
  });

  test('a mark behind a line of invisible characters, before or after the value', () => {
    const unseen = '\u200b'.repeat(2_000);
    for (const file of [(v: string) => `${NAME} =\n${unseen}\n${v}\n`, (v: string) => `${v}\n${unseen}\n${NAME}\n`]) {
      const r = repo({ 'x.txt': file(SAMPLE) });
      refuses(r, r.commit({ 'x.txt': file(AWS) }), 'x.txt');
    }
  });

  test('a control character beside the value, in a file with a NUL', () => {
    const r = repo({ 'x.txt': `bin\0ary\n\n\n${NAME} =\n` });
    refuses(r, r.commit({ 'x.txt': `bin\0ary\n\n\n${NAME} =\n\x01 ${AWS}\n` }), 'x.txt');
  });

  test('a line just under the size one scan takes', () => {
    const r = repo({ 'x.txt': `${NAME} =\n` });
    refuses(r, r.commit({ 'x.txt': `${NAME} =\n${AWS} ${'ab '.repeat(349_500)}\n` }), 'x.txt');
  });
});
