/**
 * What somebody new gets from the README's Claude Code and Codex commands: the
 * tested release, and an install that takes the next one. The commands run
 * exactly as the README prints them, in a throwaway HOME.
 *
 * GSTACK_README says which README, a file or a page on github.com:
 *   (unset)  this checkout's README.md, installed from a local stand-in for
 *            GitHub built from this checkout, with main ahead of the release
 *   a URL    that page as served, installed from the real GitHub (network, a
 *            minute or so each):
 *            GSTACK_README=https://github.com/garrytan/gstack bun test test/readme-install.test.ts
 * The next release can only be simulated, so for the upgrade git is pointed at
 * a local copy in which stable has moved on.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, cleanupFixtures, cleanupSeed, makeFixture, makeSource, put } from './helpers/install-fixture';

afterEach(cleanupFixtures);
afterAll(cleanupSeed);

const README = process.env.GSTACK_README || join(ROOT, 'README.md');
const LIVE = /^https:\/\//.test(README);
const GITHUB = 'https://github.com/garrytan/gstack.git';
const NEXT = '9999.0.0.0';
const LIMIT = LIVE ? 600_000 : 120_000;

/** The one command line in the README that clones into `dir`. */
async function command(dir: string): Promise<string> {
  let text = LIVE ? await (await fetch(README, { redirect: 'follow' })).text() : readFileSync(README, 'utf8');
  if (LIVE) text = text.replace(/\\n/g, '\n').replace(/\\u003c/g, '<').replace(/\\u003e/g, '>').replace(/\\u0026/g, '&').replace(/\\?"/g, '\n').replace(/<[^>]*>/g, '').replace(/&amp;/g, '&');
  const found = [...new Set(text.split('\n').map(l => l.trim()).filter(l => l.startsWith('git clone ') && l.includes(` ${dir} && `)))];
  expect(found, `the command in ${README} that clones into ${dir}`).toHaveLength(1);
  return found[0]!;
}

function machine() {
  const f = makeFixture();
  rmSync(join(f.home, '.gstack'), { recursive: true });
  const env: Record<string, string> = {
    ...(LIVE ? { PATH: process.env.PATH!, HOME: f.home, TMPDIR: f.dir, LANG: 'C.UTF-8' } : f.env),
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x', GIT_CONFIG_NOSYSTEM: '1',
  };
  const github = join(f.dir, 'github.git');
  const git = (...args: string[]) => execFileSync('git', ['-C', github, ...args], { encoding: 'utf8', timeout: LIMIT, env }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', github], { timeout: 30_000, env });
  if (LIVE) git('fetch', '-q', '--depth', '1', GITHUB, '+refs/heads/stable:refs/heads/stable', '+refs/heads/main:refs/heads/main');
  else {
    const source = makeSource(f, join(f.dir, 'source'));
    for (const args of [['init', '-q', '-b', 'main'], ['add', '-A', '-f'], ['commit', '-q', '-m', 'release'], ['push', '-q', github, 'main', 'main:stable', 'main:refs/tags/v1.0.0'], ['commit', '-q', '--allow-empty', '-m', 'merged since'], ['push', '-q', github, 'main']])
      execFileSync('git', args, { cwd: source, timeout: 60_000, env });
    // A clone stamps the stub binaries with its own time, and setup would rebuild them.
    put(join(f.dir, 'template/hooks/post-checkout'), '#!/bin/sh\ntouch -t 204001010000 browse/dist/browse browse/dist/.build-complete design/dist/design make-pdf/dist/pdf\n', 0o755);
    env.GIT_TEMPLATE_DIR = join(f.dir, 'template');
  }
  const redirect = () => put(join(f.home, '.gitconfig'), `[url "file://${github}"]\n\tinsteadOf = ${GITHUB}\n`);
  if (!LIVE) redirect();
  return {
    home: f.home,
    released: git('rev-parse', 'stable'),
    run: (script: string, extra: Record<string, string> = {}) => {
      const r = spawnSync('bash', ['-c', script], { cwd: f.home, env: { ...env, ...extra }, encoding: 'utf8', timeout: LIMIT, input: '', maxBuffer: 1 << 26 });
      return { status: r.status, out: r.stdout + r.stderr };
    },
    /** The next release: main's files under a new version, tagged, with main ahead of it again. */
    release: () => {
      const index = { ...env, GIT_INDEX_FILE: join(f.dir, 'index') };
      const plumb = (input: string, ...args: string[]) => execFileSync('git', ['-C', github, ...args], { encoding: 'utf8', timeout: 60_000, env: index, input }).trim();
      plumb('', 'read-tree', 'main');
      plumb('', 'update-index', '--add', '--cacheinfo', `100644,${plumb(NEXT + '\n', 'hash-object', '-w', '--stdin')},VERSION`);
      const tree = plumb('', 'write-tree');
      const next = plumb('', 'commit-tree', tree, '-p', 'stable', '-m', 'next release');
      git('update-ref', 'refs/heads/stable', next);
      git('update-ref', `refs/tags/v${NEXT}`, next);
      git('update-ref', 'refs/heads/main', plumb('', 'commit-tree', tree, '-p', next, '-m', 'merged since'));
      redirect();
      return next;
    },
  };
}

/** The commands /gstack-upgrade gives the agent for a git install, from the skill as installed. */
function upgradeStep(skill: string): string {
  const text = readFileSync(skill, 'utf8');
  const block = /```bash\n([\s\S]*?)```/.exec(text.slice(text.indexOf('### Step 4: Upgrade')))?.[1];
  if (!block?.includes('gstack-ff-update')) throw new Error(`no upgrade step in ${skill}`);
  return block;
}

describe.skipIf(process.platform === 'win32')(`the install commands in ${README}`, () => {
  // Value: protects=a new user's install is the tagged release, says it follows stable, and /gstack-upgrade moves it to the next release and not to main;
  // fails_when=the README clones main, or clones stable in a way the release's own setup or upgrade can't follow; why_new=no test ran the README's commands,
  // which installed 26 unreleased commits; seam=git's insteadOf; no_claim=the Capy command
  test.each([
    ['Claude Code', '~/.claude/skills/gstack', ['.claude/skills/gstack-upgrade/SKILL.md']],
    ['Codex', '~/gstack', ['.codex/skills/gstack-upgrade/SKILL.md', '.agents/skills/gstack-upgrade/SKILL.md']],
  ])('%s: installs the release, then upgrades to the next one', async (_, dir, skills) => {
    const line = await command(dir);
    const m = machine();
    const checkout = join(m.home, dir.slice(2));
    const head = () => m.run(`git -C ${checkout} rev-parse HEAD`).out.trim();

    const installed = m.run(line);
    expect(installed.status, installed.out).toBe(0);
    expect(head(), 'the commit installed is the release').toBe(m.released);
    expect(installed.out.split('\n').filter(l => l.startsWith('Update channel: ')).map(l => l.split(' ')[2])).toEqual(['stable']);

    const next = m.release();
    const skill = skills.map(s => join(m.home, s)).find(s => existsSync(s))!;
    const upgraded = m.run(upgradeStep(skill), { INSTALL_DIR: checkout });
    expect(upgraded.status, upgraded.out).toBe(0);
    expect(head(), 'the commit after the upgrade is the next release').toBe(next);
    expect(upgraded.out).toContain(NEXT);
  }, LIMIT * 2);
});
