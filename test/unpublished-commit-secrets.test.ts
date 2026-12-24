/**
 * A key committed and then deleted before the push is in no final file, and pushing publishes the commit that holds it. Both
 * checks read every commit the remote doesn't have: pregate's `secrets` (which `gstack-ship-release push` runs before every
 * push) and bin/gstack-redact-prepush. Real repositories on disk, because the behavior under test is git's own.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { commitAdditions, commitsBeyond } from '../lib/commit-additions';
import { gitEnv } from './helpers/git-env';
import { RELEASE, lineOf, shipFixture } from './helpers/ship-bin-fixture';

setDefaultTimeout(180_000);

const BIN = path.resolve(import.meta.dir, '..', 'bin');
const ZERO = '0'.repeat(40);
/** Made up, and put together here so this file never holds a key-shaped line. */
const KEY = ['ghp', 'Zq8Lm2Xv7Nc4Rt9Wy1Kp6Hd3Fs5Gb0Jx8Ue2'].join('_');
const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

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
  const pregate = (extra: NodeJS.ProcessEnv = {}): Outcome & { status: string } => {
    const r = spawn('gstack-pregate', ['--base', 'main', '--only', 'secrets', '--json'], '', extra);
    const check = JSON.parse(r.stdout).checks.find((c: { id: string }) => c.id === 'secrets');
    return { refused: !['pass', 'warn'].includes(check.status), status: check.status, text: [check.detail, ...(check.lines ?? []), check.fix ?? ''].join('\n') };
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

  test('a commit only a stale tracking ref holds is read again', () => {
    const r = repo();
    const bad = r.commit({ 'k.env': `T=${KEY}\n` });
    r.git('push', '-q', 'origin', 'feat');
    r.git('--git-dir', r.origin, 'update-ref', '-d', 'refs/heads/feat');
    r.commit({ 'k.env': 'T=\n' });
    expect(r.git('rev-parse', 'origin/feat')).toBe(bad);
    expectRefusal(r.hook(), bad, 'k.env:1');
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
      f.markPrompted();
      expect(f.run(RELEASE, ['push', '--branch', 'feat']).stdout).toContain('SECRETS: pass');
      const tree = f.git('rev-parse', 'HEAD^{tree}').stdout;
      f.write({ 'k.env': `T=${KEY}\n` }); f.commit('add');
      const bad = f.git('rev-parse', 'HEAD').stdout.trim();
      f.git('rm', '-q', 'k.env'); f.git('commit', '-qm', 'drop');
      expect(f.git('rev-parse', 'HEAD^{tree}').stdout).toBe(tree);
      for (const early of [[], ['--early']]) {
        const r = f.run(RELEASE, ['push', '--branch', 'feat', ...early]);
        expect(lineOf(r.stdout, 'PUSH')).toBe('PUSH: failed reason=PUSH_REFUSED');
        expectRefusal({ refused: r.status !== 0, text: r.stdout }, bad, 'k.env');
      }
      expect(f.git('--git-dir', f.origin, 'cat-file', '-e', bad).status).not.toBe(0);
    } finally { f.cleanup(); }
  });

  test('a first push to an origin with no base branch is read too', () => {
    const f = shipFixture();
    try {
      f.markPrompted();
      f.git('--git-dir', f.origin, 'update-ref', '-d', 'refs/heads/main');
      f.git('update-ref', '-d', 'refs/remotes/origin/main');
      f.git('symbolic-ref', '-d', 'refs/remotes/origin/HEAD');
      f.write({ 'k.env': `T=${KEY}\n` }); f.commit('add');
      const bad = f.git('rev-parse', 'HEAD').stdout.trim();
      f.git('rm', '-q', 'k.env'); f.git('commit', '-qm', 'drop');
      const r = f.run(RELEASE, ['push', '--branch', 'feat'], { GSTACK_REDACT_PREPUSH: 'skip' });
      expectRefusal({ refused: r.status !== 0, text: r.stdout }, bad, 'k.env');
      f.git('reset', '-q', '--hard', `${bad}^`);
      expect(lineOf(f.run(RELEASE, ['push', '--branch', 'feat']).stdout, 'PUSH')).toMatch(/^PUSH: pushed /);
    } finally { f.cleanup(); }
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
