/**
 * A key whose marking text is on a line another commit added, or on one that was already there. Both checks read the whole
 * file at each commit; a key on a line nobody touched never stops a push.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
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
      if (text === null) fs.rmSync(path.join(dir, name)); else fs.writeFileSync(path.join(dir, name), text);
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
  const hook = () => {
    const r = run(path.join(BIN, 'gstack-redact-prepush'), ['origin', origin], `refs/heads/feat ${git('rev-parse', 'HEAD')} refs/heads/feat ${'0'.repeat(40)}\n`);
    return { refused: r.status !== 0, text: r.stderr };
  };
  const pregate = () => {
    const r = run(path.join(BIN, 'gstack-pregate'), ['--base', 'main', '--only', 'secrets', '--json']);
    const check = JSON.parse(r.stdout).checks.find((c: { id: string }) => c.id === 'secrets');
    return { refused: !['pass', 'warn'].includes(check.status), text: [check.detail, ...(check.lines ?? []), check.fix ?? ''].join('\n') };
  };
  return { git, commit, both: () => [['hook', hook()], ['pregate', pregate()]] as const };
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
