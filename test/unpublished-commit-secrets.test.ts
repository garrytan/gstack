/**
 * A key committed and then deleted before the push is in no final file, and pushing publishes the commit that holds it. Both
 * checks read every commit the remote doesn't have: pregate's `secrets` (which `gstack-ship-release push` runs before every
 * push) and bin/gstack-redact-prepush. Real repositories on disk, because the behavior under test is git's own.
 */
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { commitAdditions, commitsBeyond } from '../lib/commit-additions';
import { firstPushSecrets, pushSecrets } from '../lib/ship-push-secrets';
import { gitEnv } from './helpers/git-env';
import { RELEASE, lineOf, shipFixture } from './helpers/ship-bin-fixture';

setDefaultTimeout(180_000);

const BIN = path.resolve(import.meta.dir, '..', 'bin');
const ZERO = '0'.repeat(40);
/** Made up, and put together here so this file never holds a key-shaped line. */
const KEY = ['ghp', 'Zq8Lm2Xv7Nc4Rt9Wy1Kp6Hd3Fs5Gb0Jx8Ue2'].join('_');
const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

/** pushSecrets runs gstack-pregate with this process's environment, which writes its records under these. */
const STATE = ['HOME', 'GSTACK_HOME', 'GSTACK_STATE_ROOT'] as const;
const saved = STATE.map(k => process.env[k]);
let state = '';
beforeAll(() => { state = fs.mkdtempSync(path.join(os.tmpdir(), 'unpublished-state-')); for (const k of STATE) process.env[k] = state; });
afterAll(() => { STATE.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; }); fs.rmSync(state, { recursive: true, force: true }); });

type Files = Record<string, string | Buffer | null>;
interface Outcome { refused: boolean; text: string }

function repo(base: Files = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unpublished-')));
  roots.push(root);
  const dir = path.join(root, 'work');
  const origin = path.join(root, 'origin.git');
  fs.mkdirSync(dir);
  const env = gitEnv({ HOME: root, GSTACK_STATE_ROOT: path.join(root, 'state'), GSTACK_HOME: path.join(root, 'state'), GSTACK_REDACT_PREPUSH: undefined });
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', env, timeout: 30_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const write = (files: Files) => {
    for (const [rel, text] of Object.entries(files)) {
      const file = path.join(dir, rel);
      if (text === null) { fs.rmSync(file); continue; }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
  };
  const commit = (files: Files, message = 'change') => { write(files); git('add', '-A'); git('commit', '-qm', message); return git('rev-parse', 'HEAD'); };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'fixture@example.test');
  git('config', 'user.name', 'Fixture');
  commit({ README: 'base\n', ...base }, 'base');
  git('init', '-q', '--bare', origin);
  git('remote', 'add', 'origin', origin);
  git('push', '-q', 'origin', 'main');
  git('fetch', '-q', 'origin');
  git('checkout', '-qb', 'feat');
  const spawn = (bin: string, args: string[], input: string, extra: NodeJS.ProcessEnv = {}) => spawnSync(path.join(BIN, bin), args, { cwd: dir, encoding: 'utf8', input, env: { ...env, ...extra }, timeout: 120_000 });
  const hook = (remoteSha = ZERO, extra: NodeJS.ProcessEnv = {}, lines?: string): Outcome => {
    const r = spawn('gstack-redact-prepush', ['origin', origin], lines ?? `refs/heads/feat ${git('rev-parse', 'HEAD')} refs/heads/feat ${remoteSha}\n`, extra);
    return { refused: r.status !== 0, text: r.stderr };
  };
  const pregate = (extra: NodeJS.ProcessEnv = {}): Outcome & { status: string; inputs: Record<string, string> } => {
    const r = spawn('gstack-pregate', ['--base', 'main', '--only', 'secrets', '--json'], '', extra);
    const check = JSON.parse(r.stdout).checks.find((c: { id: string }) => c.id === 'secrets');
    return { refused: !['pass', 'warn'].includes(check.status), status: check.status, inputs: check.inputs, text: [check.detail, ...(check.lines ?? []), check.fix ?? ''].join('\n') };
  };
  return { root, dir, origin, git, write, commit, hook, pregate };
}
type Repo = ReturnType<typeof repo>;
const CHECKS: Array<[string, (r: Repo) => Outcome]> = [['the pre-push hook', r => r.hook()], ['pregate secrets', r => r.pregate()]];

function expectRefusal(found: Outcome, commit: string, file: string): void {
  expect(found).toMatchObject({ refused: true });
  expect(found.text).toContain(commit.slice(0, 12));
  expect(found.text).toContain(file);
  expect(found.text).toContain('every commit that holds it');
  expect(found.text).not.toContain(KEY);
}

/** Merges a moved origin/main into feat, with `extra` slipped into the merge commit. */
function mergeBase(r: Repo, moved: Files[], extra: Files = {}): string {
  r.git('checkout', '-q', 'main');
  for (const files of moved) r.commit(files, 'main moves');
  r.git('push', '-q', 'origin', 'main');
  r.git('checkout', '-q', 'feat');
  spawnSync('git', ['merge', '-q', '--no-commit', '--no-ff', 'main'], { cwd: r.dir, env: gitEnv(), timeout: 30_000 });
  r.git('rev-parse', '--verify', 'MERGE_HEAD');
  return r.commit(extra, 'merge main');
}

/** Another clone moves `branch` on origin: runs `args`, commits `files` and force-pushes. */
function otherClone(r: Repo, branch: string, args: string[], files: Record<string, string>): void {
  const dir = path.join(r.root, `other-${branch}`);
  const git = (...a: string[]) => { const run = spawnSync('git', ['-c', 'user.name=Other', '-c', 'user.email=other@example.test', ...a], { cwd: fs.existsSync(dir) ? dir : r.root, env: gitEnv(), encoding: 'utf8', timeout: 30_000 }); if (run.status !== 0) throw new Error(run.stderr); };
  git('clone', '-q', '-b', branch, r.origin, dir);
  if (args.length) git(...args);
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text);
  git('add', '-A');
  git('commit', '-qm', 'their change');
  git('push', '-qf', 'origin', branch);
}

for (const [name, check] of CHECKS) describe(`${name} reads every commit the remote doesn't have`, () => {
  test('a key a later commit deleted refuses the push, and the printed steps clear it', () => {
    const r = repo();
    r.commit({ 'src/a.ts': 'export const a = 1;\n' });
    const bad = r.commit({ 'src/config.ts': `// one\nconst t = '${KEY}';\n` });
    r.commit({ 'src/config.ts': 'const t = process.env.T;\n' });
    r.commit({ 'src/b.ts': 'export const b = 2;\n' });
    const found = check(r);
    expectRefusal(found, bad, 'src/config.ts');
    const reset = /`git reset --soft ([0-9a-f]{12}\^)`/.exec(found.text);
    expect(reset).not.toBeNull();
    r.git('reset', '-q', '--soft', reset![1]!);
    r.git('commit', '-qm', 'one clean commit');
    expect(check(r)).toMatchObject({ refused: false });
  });

  test('a key only the last commit adds names that commit and says to amend it', () => {
    const r = repo();
    const bad = r.commit({ 'config.env': `T=${KEY}\n` });
    const found = check(r);
    expectRefusal(found, bad, 'config.env');
    expect(found.text).toContain('git commit -a --amend');
  });

  test('a key slipped into a merge refuses, also after a later commit deletes it, as text and in a file git calls binary', () => {
    for (const files of [{ 'src/new.ts': `const t = '${KEY}';\n` }, { 'data.bin': Buffer.from(`\0\0${KEY}\0\0\n`) }, { 'src/odd.ts': `const t = '${KEY}';\n`, '.gitattributes': 'src/odd.ts -diff\n' }] as Files[]) {
      const r = repo();
      r.commit({ 'b.ts': 'b\n' });
      const file = Object.keys(files)[0]!;
      const bad = mergeBase(r, [{ 'm.ts': 'm\n' }], files);
      expect(check(r).refused).toBe(true);
      r.commit({ [file]: null });
      const found = check(r);
      expectRefusal(found, bad, file);
      expect(found.text).toContain('--rebase-merges');
    }
  });

  test('a key in the first commit of an unrelated history refuses', () => {
    const r = repo();
    r.git('checkout', '-q', '--orphan', 'other');
    const bad = r.commit({ 'old.env': `T=${KEY}\n` });
    r.commit({ 'old.env': null, 'x.ts': 'x\n' });
    r.git('checkout', '-q', 'feat');
    r.git('merge', '-q', '--allow-unrelated-histories', '-m', 'join', 'other');
    const found = check(r);
    expectRefusal(found, bad, 'old.env');
    expect(found.text).toContain('--rebase-merges --root');
  });

  test('commits a merge of the base brought in never refuse, nor does a commit the remote already has', () => {
    const r = repo();
    r.commit({ 'b.ts': 'b\n' });
    mergeBase(r, [{ 'theirs.env': `T=${KEY}\n` }, { 'theirs.env': 'T=\n' }]);
    expect(check(r)).toMatchObject({ refused: false });
    r.commit({ 'mine.env': `T=${KEY}\n` });
    r.git('push', '-q', 'origin', 'feat');
    r.commit({ 'mine.env': null });
    expect(check(r)).toMatchObject({ refused: false });
  });

  test('a clean branch passes, and so does a push of nothing', () => {
    const r = repo();
    expect(check(r)).toMatchObject({ refused: false });
    r.commit({ 'a.py': 'def fetch(\n    *,\n    session: HttpSession,\n) -> None:\n    pass\n' });
    r.git('mv', 'README', 'READ ME');
    r.commit({ 'a.py': 'pass\n' });
    expect(check(r)).toMatchObject({ refused: false });
  });

  test('a commit only a stale tracking ref holds is read again', () => {
    const r = repo();
    const bad = r.commit({ 'k.env': `T=${KEY}\n` });
    r.git('push', '-q', 'origin', 'feat');
    r.git('--git-dir', r.origin, 'update-ref', '-d', 'refs/heads/feat');
    r.commit({ 'k.env': 'T=\n' });
    expect(r.git('rev-parse', 'origin/feat')).toBe(bad);
    expectRefusal(check(r), bad, 'k.env');
  });

  test('a commit somebody took out of the remote branch is read again, though this clone never fetched the new tip', () => {
    const r = repo();
    const bad = r.commit({ 'k.env': `T=${KEY}\n` });
    r.git('push', '-q', 'origin', 'feat');
    otherClone(r, 'feat', ['reset', '-q', '--hard', 'HEAD^'], { 'theirs.ts': 'clean\n' });
    r.commit({ 'k.env': 'T=\n' });
    expectRefusal(check(r), bad, 'k.env');
    expect(r.git('rev-parse', 'origin/feat')).toBe(bad);
  });

  test('base commits never refuse when the remote base has moved past what this clone fetched', () => {
    const r = repo();
    mergeBase(r, [{ 'theirs.env': `T=${KEY}\n` }, { 'theirs.env': 'T=\n' }]);
    otherClone(r, 'main', [], { 'later.ts': 'x\n' });
    r.commit({ 'mine.ts': 'x\n' });
    const before = r.git('for-each-ref');
    expect(check(r)).toMatchObject({ refused: false });
    expect(r.git('for-each-ref')).toBe(before);
  });

  test('a commit another remote already has still refuses, and says to update the fork rather than rewrite it', () => {
    const r = repo();
    const upstream = path.join(r.root, 'upstream.git');
    r.git('clone', '-q', '--bare', r.origin, upstream);
    r.git('remote', 'add', 'upstream', upstream);
    const theirs = r.commit({ 'k.env': `T=${KEY}\n` });
    r.commit({ 'k.env': 'T=\n' });
    r.git('push', '-q', 'upstream', 'feat:main');
    r.git('fetch', '-q', 'upstream');
    r.commit({ mine: 'clean\n' });
    const found = check(r);
    expectRefusal(found, theirs, 'k.env');
    expect(found.text).toContain(`${theirs.slice(0, 12)} is already on another remote`);
    expect(found.text).toContain('so is the key: replace it if it is yours');
    expect(found.text).toContain('Sync fork');
    r.git('push', '-q', r.origin, 'upstream/main:main');
    expect(check(r)).toMatchObject({ refused: false });
    const mine = r.commit({ 'k.env': `T=${KEY}\n` });
    const own = check(r);
    expectRefusal(own, mine, 'k.env');
    expect(own.text).not.toContain('is already on');
  });

  test('a merged file git calls binary refuses when its name is not UTF-8, because its lines can\'t be asked for', () => {
    const r = repo();
    r.commit({ 'b.ts': 'b\n' });
    r.git('checkout', '-q', 'main');
    r.commit({ 'm.ts': 'm\n' });
    r.git('push', '-q', 'origin', 'main');
    r.git('checkout', '-q', 'feat');
    const git = (args: string[], input: string | Buffer) => spawnSync('git', args, { cwd: r.dir, env: { ...gitEnv(), GIT_INDEX_FILE: path.join(r.root, 'index') }, input, encoding: 'utf8', timeout: 30_000 }).stdout.trim();
    const blob = git(['hash-object', '-w', '--stdin'], Buffer.from(`\0\0${KEY}\0\0\n`));
    git(['read-tree', 'feat'], '');
    git(['update-index', '-z', '--index-info'], Buffer.concat([Buffer.from(`100644 ${blob}\tdata-`), Buffer.from([0xff]), Buffer.from('.bin\0')]));
    const bad = git(['commit-tree', git(['write-tree'], ''), '-p', 'feat', '-p', 'main', '-m', 'merge main'], '');
    const last = git(['commit-tree', 'feat^{tree}', '-p', bad, '-m', 'drop it'], '');
    r.git('update-ref', 'refs/heads/feat', last);
    const found = check(r);
    expect(found).toMatchObject({ refused: true });
    expect(found.text).toContain(bad.slice(0, 12));
    expect(found.text).not.toContain(KEY);
  });

  test('a git that stops partway through the commits refuses', () => {
    const r = repo();
    r.commit({ 'a.ts': 'a\n' });
    const shim = path.join(r.root, 'shim');
    fs.mkdirSync(shim);
    const real = Bun.which('git')!;
    fs.writeFileSync(path.join(shim, 'git'), `#!/bin/sh\ncase " $* " in *" diff-tree --stdin "*) kill -KILL $$ ;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
    const extra = { PATH: `${shim}${path.delimiter}${process.env.PATH}` };
    expect(name === 'pregate secrets' ? r.pregate(extra) : r.hook(ZERO, extra)).toMatchObject({ refused: true });
  });
});

describe('the pre-push hook', () => {
  test('reads each commit whatever the remote sha, and once when a push names many refs', () => {
    const r = repo();
    const start = r.git('rev-parse', 'HEAD');
    const bad = r.commit({ 'k.env': `T=${KEY}\n` });
    const tip = r.commit({ 'k.env': 'T=\n' });
    expectRefusal(r.hook(start), bad, 'k.env:1');
    const found = r.hook(ZERO, {}, [tip, bad].map(c => `refs/heads/feat ${c} refs/heads/feat ${start}\n`).join(''));
    expectRefusal(found, bad, 'k.env');
    expect(found.text.match(/every commit that holds it/g)).toHaveLength(1);
  });

  test('a destination that can\'t be asked is not taken to hold what its tracking refs say', () => {
    const r = repo();
    const start = r.git('rev-parse', 'HEAD');
    const bad = r.commit({ 'k.env': `T=${KEY}\n` });
    r.git('push', '-q', 'origin', 'feat');
    r.commit({ 'k.env': 'T=\n' });
    fs.renameSync(r.origin, `${r.origin}.moved`);
    expectRefusal(r.hook(start), bad, 'k.env');
    expect(r.hook(bad)).toMatchObject({ refused: false });
  });

  test('a destination that can\'t be asked is named as the reason before anyone rewrites a commit it has', () => {
    const r = repo();
    r.commit({ 'k.env': `T=${KEY}\n` });
    r.commit({ 'k.env': 'T=\n' });
    r.git('push', '-q', 'origin', 'feat:main');
    r.git('fetch', '-q', 'origin');
    expect(r.hook()).toMatchObject({ refused: false });
    fs.renameSync(r.origin, `${r.origin}.moved`);
    const found = r.hook();
    expect(found).toMatchObject({ refused: true });
    expect(found.text).toContain("couldn't be asked which commits it already has");
    expect(found.text).toContain("Don't rewrite those");
  });

  test('the committed allowlist covers a benign value in an older commit too', () => {
    const r = repo();
    r.commit({ 'k.env': `T=${KEY}\n` });
    r.commit({ 'k.env': 'T=\n', '.gstack-redact-allowlist': `${KEY}\n` });
    const found = r.hook();
    expect(found).toMatchObject({ refused: false });
    expect(found.text).toContain('k.env:1');
  });
});

describe('pregate secrets', () => {
  test('a key in HEAD that only the working tree deleted fails', () => {
    const r = repo();
    const bad = r.commit({ 'k.env': `T=${KEY}\n` });
    r.write({ 'k.env': 'T=\n' });
    expectRefusal(r.pregate(), bad, 'k.env');
  });

  test('the base policy\'s allowlist covers a benign value in an older commit too', () => {
    const r = repo({ '.gstack/pregate.json': JSON.stringify({ allowlist: [{ finding: 'github.pat', paths: ['fixtures/**'], reason: 'made-up token' }] }) });
    r.commit({ 'fixtures/k.env': `T=${KEY}\n` });
    r.commit({ 'fixtures/k.env': 'T=\n' });
    const found = r.pregate();
    expect(found).toMatchObject({ refused: false });
    expect(found.text).toContain('allowlisted github.pat');
  });

  test('a pin for a file\'s final bytes doesn\'t cover the real key an older commit had there', () => {
    const pem = (body: string) => `${'-'.repeat(5)}BEGIN PRIVATE KEY${'-'.repeat(5)}\n${body}\n${'-'.repeat(5)}END PRIVATE KEY${'-'.repeat(5)}\n`;
    const sample = pem('made up test key');
    const r = repo({ '.gstack/pregate.json': JSON.stringify({ allowlist: [{ findings: ['pem.private_key'], files: { 'fixtures/key.pem': createHash('sha256').update(sample).digest('hex') }, source: 'made for this test', reason: 'made-up key' }] }) });
    r.commit({ 'fixtures/key.pem': sample });
    expect(r.pregate()).toMatchObject({ refused: false });
    r.git('reset', '-q', '--hard', 'HEAD^');
    const bad = r.commit({ 'fixtures/key.pem': pem('this stands for a real one') });
    r.commit({ 'fixtures/key.pem': sample });
    expectRefusal(r.pregate(), bad, 'fixtures/key.pem');
  });

  test('a push goes to every push URL, so a commit only one of them has is read', () => {
    const r = repo();
    const bad = r.commit({ 'k.env': `T=${KEY}\n` });
    r.git('push', '-q', 'origin', 'feat');
    r.commit({ 'k.env': 'T=\n' });
    const other = path.join(r.root, 'public.git');
    r.git('init', '-q', '--bare', other);
    r.git('push', '-q', other, 'main');
    r.git('remote', 'set-url', '--push', 'origin', r.origin);
    r.git('remote', 'set-url', '--push', '--add', 'origin', other);
    expectRefusal(r.pregate(), bad, 'k.env');
  });

  test('origin is asked without letting SSH stop for an answer, and an origin that can\'t be asked is recorded', () => {
    const r = repo();
    r.commit({ 'a.ts': 'a\n' });
    r.git('remote', 'set-url', 'origin', 'git@example.test:a/b.git');
    const seen = path.join(r.root, 'seen');
    const found = r.pregate({ GIT_SSH_VARIANT: 'ssh', GIT_SSH_COMMAND: `echo "$SSH_ASKPASS_REQUIRE $SSH_ASKPASS" > "${seen}"; false` });
    expect(found).toMatchObject({ status: 'pass', inputs: { origin: 'not asked' } });
    expect(fs.readFileSync(seen, 'utf8')).toBe('force false\n');
  });

  test('a Python line that is code in its file passes; the same words in a string fail', () => {
    const r = repo();
    r.commit({ 'app.py': 'def fetch(\n    *,\n    session: HttpSession,\n) -> None:\n    pass\n' });
    r.commit({ 'app.py': 'pass\n' });
    expect(r.pregate()).toMatchObject({ refused: false });
    const bad = r.commit({ 'conf.py': 'CONFIG = """\npassword: Fk2pQ9vXz4wL7mN3rT6yB1cD5eG0hJx\n"""\n' });
    r.commit({ 'conf.py': 'pass\n' });
    expectRefusal(r.pregate(), bad, 'conf.py, line 2');
  });
});

describe('gstack-ship-release push', () => {
  test('a key added and deleted after a passing pregate leaves the same tree and is still refused', () => {
    const f = shipFixture();
    try {
      expect(f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']).stdout).toContain('SECRETS: pass');
      const tree = f.git('rev-parse', 'HEAD^{tree}').stdout;
      f.write({ 'k.env': `T=${KEY}\n` }); f.commit('add');
      const bad = f.git('rev-parse', 'HEAD').stdout.trim();
      f.git('rm', '-q', 'k.env'); f.git('commit', '-qm', 'drop');
      expect(f.git('rev-parse', 'HEAD^{tree}').stdout).toBe(tree);
      for (const early of [[], ['--early']]) {
        const r = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat', ...early]);
        expect(lineOf(r.stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REFUSED');
        expectRefusal({ refused: r.status !== 0, text: r.stdout }, bad, 'k.env');
      }
      expect(f.git('--git-dir', f.origin, 'cat-file', '-e', bad).status).not.toBe(0);
    } finally { f.cleanup(); }
  });

  test('a first push to an origin with no base branch is read too', () => {
    const f = shipFixture();
    try {
      f.git('--git-dir', f.origin, 'update-ref', '-d', 'refs/heads/main');
      f.git('update-ref', '-d', 'refs/remotes/origin/main');
      f.git('symbolic-ref', '-d', 'refs/remotes/origin/HEAD');
      f.write({ 'k.env': `T=${KEY}\n` }); f.commit('add');
      const bad = f.git('rev-parse', 'HEAD').stdout.trim();
      f.git('rm', '-q', 'k.env'); f.git('commit', '-qm', 'drop');
      const r = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat'], { GSTACK_REDACT_PREPUSH: 'skip' });
      expectRefusal({ refused: r.status !== 0, text: r.stdout }, bad, 'k.env');
      f.git('reset', '-q', '--hard', `${bad}^`);
      expect(lineOf(f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']).stdout, 'PUSH')).toMatch(/^PUSH: pushed /);
    } finally { f.cleanup(); }
  });

  test('a commit made while the scan runs is not pushed', () => {
    const f = shipFixture();
    try {
      const scanned = f.git('rev-parse', 'HEAD').stdout.trim();
      const real = Bun.which('git')!;
      const moved = path.join(f.root, 'moved');
      const as = `"${real}" -c user.name=F -c user.email=f@example.com`;
      fs.writeFileSync(path.join(f.stubDir, 'git'), `#!/bin/sh\ncase " $* " in *" diff-tree --stdin -r --root "*) if [ ! -e "${moved}" ]; then : > "${moved}"; ${as} commit -q --allow-empty -m moved; fi ;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
      const r = f.run(RELEASE, ['push', '--sha', f.sha(), '--branch', 'feat']);
      expect(fs.existsSync(moved)).toBe(true);
      expect(lineOf(r.stdout, 'PUSH')).toBe(`PUSH: pushed remote=origin ref=feat head=${scanned}`);
      expect(f.git('ls-remote', '--heads', 'origin', 'refs/heads/feat').stdout).toStartWith(scanned);
    } finally { f.cleanup(); }
  });

  test('refuses when origin can\'t say which commits it has, on a first push and on a later one', () => {
    const r = repo();
    const head = r.commit({ 'a.ts': 'a\n' });
    expect(pushSecrets(r.dir, head, 'main', 'origin')).toEqual({ line: expect.stringContaining('SECRETS: pass') });
    expect(pushSecrets(r.dir, r.git('rev-parse', 'main'), 'main', 'origin').stop).toContain('HEAD changed');
    r.git('remote', 'set-url', '--push', 'origin', path.join(r.root, 'gone.git'));
    for (const found of [pushSecrets(r.dir, head, 'main', 'origin'), firstPushSecrets(r.dir, head, 'feat', 'origin')]) expect(found.stop).toContain("origin couldn't be asked");
    r.git('remote', 'remove', 'origin');
    expect(firstPushSecrets(r.dir, head, 'feat', 'origin').stop).toContain("origin couldn't be asked");
  });

  test('a first push refuses every credential: a lesser one, one the branch allows itself, and one that two commits put together', () => {
    const google = ['AI', 'zaSyB7Qm2Xv9Nc4Rt8Wy1Kp6Hd3Fs5Gb0Jx8U'].join('');
    const value = ['Zq8Lm2Xv7Nc4Rt9Wy1Kp', '6Hd3Fs5Gb0Jx8Ue2Ab4T'].join('');
    const cases: Array<[Files[], string]> = [
      [[{ 'web.ts': `const k = '${google}';\n` }, { 'web.ts': null }], 'web.ts'],
      [[{ 'k.env': `T=${KEY}\n`, '.gstack-redact-allowlist': `${KEY}\n` }], 'k.env'],
      [[{ 'aws.ini': 'aws_secret_access_key =\n' }, { 'aws.ini': `aws_secret_access_key =\n  ${value}\n` }], 'aws.ini'],
    ];
    for (const [commits, file] of cases) {
      const r = repo();
      r.git('--git-dir', r.origin, 'update-ref', '-d', 'refs/heads/main');
      const shas = commits.map(files => r.commit(files));
      const found = firstPushSecrets(r.dir, shas.at(-1)!, 'feat', 'origin');
      expect(found.stop).toContain(file);
      expect(found.stop).toContain(shas[file === 'aws.ini' ? 1 : 0]!.slice(0, 12));
      for (const secret of [google, value, KEY]) expect(found.stop).not.toContain(secret);
      r.git('reset', '-q', '--hard', `${shas[0]}^`);
      expect(firstPushSecrets(r.dir, r.commit({ 'clean.ts': 'x\n' }), 'feat', 'origin')).toEqual({ line: 'SECRETS: pass (every commit)' });
    }
  });
});

test('commitAdditions gives each line its commit, file and line number, and a merge only its own lines', () => {
  const r = repo({ 'f.txt': 'a\nb\nc\nd\n' });
  const run = { cwd: r.dir, timeout: 30_000 };
  const first = r.commit({ 'f.txt': 'a\nX\nb\nc\nd\n++y\n', 'na me.txt': `${'f'.repeat(40)}\ndiff --git a/x b/x\n@@ -1 +1 @@\n` });
  const merge = mergeBase(r, [{ 'f.txt': 'A\nb\nc\nd\n', 'big.bin': Buffer.from('\0theirs\n') }], { 'f.txt': 'A\nX\nb\nc\nnew\nd\n++y\n', 'big.bin': Buffer.from('\0theirs\nmine\n') });
  const commits = commitsBeyond('HEAD', ['--remotes=origin/*'], run);
  expect(commits).toEqual([merge, first]);
  const rows = commitAdditions(commits, run).map(a => [a.commit, a.file, a.lines, a.text]);
  expect(rows).toHaveLength(4);
  expect(rows).toEqual(expect.arrayContaining([
    [merge, 'f.txt', [5], 'new'],
    [merge, 'big.bin', [2], 'mine'],
    [first, 'f.txt', [2, 6], 'X\n++y'],
    [first, 'na me.txt', [1, 2, 3], `${'f'.repeat(40)}\ndiff --git a/x b/x\n@@ -1 +1 @@`],
  ]));
});
