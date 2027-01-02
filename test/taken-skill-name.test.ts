/**
 * A person already has their own skill called `captain` or `review`. Setup
 * installs only that gstack skill as `gstack-<name>`, never touches theirs, and
 * goes back to the plain name once theirs is gone. Runs the real setup, relink
 * and uninstall in a throwaway home.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupFixtures, cleanupSeed, makeFixture, makeSource, put, runSetup, tree, type Fixture } from './helpers/install-fixture';

afterEach(cleanupFixtures);
afterAll(cleanupSeed);

const own = (name: string) => `---\nname: ${name}\ndescription: My own skill.\n---\nSay BOAT.\n`;
const nameOf = (dir: string) => /^name:\s*(\S+)/m.exec(readFileSync(join(dir, 'SKILL.md'), 'utf8'))![1];
const isGstack = (dir: string) => readFileSync(join(dir, 'SKILL.md'), 'utf8').includes('<!-- AUTO-GENERATED from');

function start(where = '.claude/skills/gstack') {
  const f = makeFixture();
  const source = makeSource(f, join(f.home, where));
  const claude = join(f.home, '.claude/skills');
  const codex = join(f.home, '.codex/skills');
  const sh = (script: string, ...args: string[]) => {
    const r = spawnSync('bash', [join(source, script), ...args], { cwd: f.home, env: f.env, encoding: 'utf8', timeout: 60_000, input: '' });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  const setup = (...args: string[]) => {
    const r = runSetup(f, join(source, 'setup'), args);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    return r.stdout + r.stderr;
  };
  return { f, source, claude, codex, sh, setup };
}
const config = (f: Fixture, extra: string) => put(join(f.home, '.gstack/config.yaml'), `telemetry: off\nartifacts_sync: off\n${extra}`);

describe.skipIf(process.platform === 'win32')('Claude Code: a name the person already uses', () => {
  test('only the taken ones are renamed, a second run changes nothing, and the plain name comes back', () => {
    const { f, source, claude, sh, setup } = start();
    put(join(claude, 'captain/SKILL.md'), own('captain'));
    put(join(claude, 'captain/notes.txt'), 'mine\n');
    const elsewhere = join(f.dir, 'dotfiles/review');
    put(join(elsewhere, 'SKILL.md'), own('review'));
    symlinkSync(elsewhere, join(claude, 'review'), 'dir');
    const mine = () => [tree(join(claude, 'captain')), tree(join(claude, 'review')), tree(elsewhere)];
    const before = mine();

    const out = setup('--no-prefix');
    expect(mine()).toEqual(before);
    for (const name of ['captain', 'review']) {
      expect(nameOf(join(claude, `gstack-${name}`))).toBe(`gstack-${name}`);
      expect(isGstack(join(claude, `gstack-${name}`))).toBe(true);
      expect(out).toContain(`You already have a skill called ${name}. It's untouched; gstack's is called gstack-${name}. In Claude Code, type: /gstack-${name}`);
    }
    expect(existsSync(join(claude, 'gstack-review/sections'))).toBe(true);
    expect(out).not.toContain('Not registered');
    expect(readdirSync(claude).filter(n => n.startsWith('gstack-')).sort()).toEqual(['gstack-captain', 'gstack-review', 'gstack-ship', 'gstack-upgrade']);
    expect(isGstack(join(claude, 'office-hours'))).toBe(true);

    const installed = tree(claude);
    setup('--no-prefix');
    expect(tree(claude)).toEqual(installed);
    expect(sh('bin/gstack-relink').status).toBe(0);
    expect(tree(claude)).toEqual(installed);

    // Theirs goes, and they had put a file of their own into gstack's folder.
    // A new render (gbrain installed) takes the old copies with it.
    rmSync(join(source, '.gstack/renamed'), { recursive: true });
    put(join(claude, 'gstack-captain/my-notes.md'), 'keep\n');
    renameSync(join(claude, 'captain'), join(claude, 'boat'));
    rmSync(join(claude, 'review'));
    expect(sh('bin/gstack-relink').status).toBe(0);
    setup('--no-prefix');
    expect(isGstack(join(claude, 'captain')) && isGstack(join(claude, 'review'))).toBe(true);
    expect(nameOf(join(claude, 'captain'))).toBe('captain');
    expect(readdirSync(join(claude, 'gstack-captain'))).toEqual(['my-notes.md']);
    expect(existsSync(join(claude, 'gstack-review'))).toBe(false);
    expect(readFileSync(join(claude, 'boat/SKILL.md'), 'utf8')).toBe(own('captain'));
  }, 120_000);

  test('both names taken: gstack\'s stays out, and setup says so', () => {
    const { claude, setup } = start();
    for (const n of ['captain', 'gstack-captain']) put(join(claude, n, 'SKILL.md'), own(n));
    const before = [tree(join(claude, 'captain')), tree(join(claude, 'gstack-captain'))];
    const out = setup('--no-prefix');
    expect([tree(join(claude, 'captain')), tree(join(claude, 'gstack-captain'))]).toEqual(before);
    expect(out).toContain('Not registered (a skill you own already uses the name; left untouched): captain\n');
    expect(out).not.toContain('You already have a skill called');
  }, 60_000);

  test('turning the skill off, --prefix and back, and uninstall remove only gstack\'s', () => {
    // A checkout whose path has no `gstack` folder in it.
    const { f, claude, sh, setup } = start('code/gs-main');
    put(join(claude, 'captain/SKILL.md'), own('captain'));
    const before = tree(join(claude, 'captain'));
    setup('--no-prefix');
    expect(nameOf(join(claude, 'gstack-captain'))).toBe('gstack-captain');

    const prefixed = setup('--prefix');
    expect(isGstack(join(claude, 'gstack-captain')) && isGstack(join(claude, 'gstack-review'))).toBe(true);
    expect(prefixed).not.toContain('Not registered');
    setup('--no-prefix');
    expect(nameOf(join(claude, 'gstack-captain'))).toBe('gstack-captain');
    expect(existsSync(join(claude, 'gstack-review'))).toBe(false);

    config(f, 'skill_prefix: false\ndisabled_skills: captain\n');
    expect(setup('--no-prefix')).not.toContain('Not registered');
    expect(existsSync(join(claude, 'gstack-captain'))).toBe(false);
    config(f, 'skill_prefix: false\n');
    setup('--no-prefix');
    expect(isGstack(join(claude, 'gstack-captain'))).toBe(true);

    const gone = sh('bin/gstack-uninstall', '--force');
    expect(gone.status, gone.out).toBe(0);
    expect(readdirSync(claude)).toEqual(['captain']);
    expect(tree(join(claude, 'captain'))).toEqual(before);
  }, 120_000);
});

describe.skipIf(process.platform === 'win32')('Codex: a name the person already uses', () => {
  // Codex goes by the name: line and loads neither of two skills that share one.
  const names = (dir: string) => readdirSync(dir).filter(n => existsSync(join(dir, n, 'SKILL.md'))).map(n => nameOf(join(dir, n)));

  test('gstack\'s gets its own name, whatever folder theirs is in, and gives the plain one back', () => {
    const { f, codex, setup } = start();
    put(join(codex, 'boats/SKILL.md'), own('"captain"'));
    put(join(f.home, '.agents/skills/review/SKILL.md'), own('review'));
    const before = [tree(join(codex, 'boats')), tree(join(f.home, '.agents'))];
    const out = setup('--host', 'codex');
    expect([tree(join(codex, 'boats')), tree(join(f.home, '.agents'))]).toEqual(before);
    expect(nameOf(join(codex, 'gstack-captain'))).toBe('gstack-captain');
    expect(existsSync(join(codex, 'gstack-review/sections'))).toBe(true);
    expect(names(codex).filter(n => n === 'captain' || n === 'review')).toEqual([]);
    expect(names(codex)).toContain('office-hours');
    expect(out).toContain('In Codex, type: $gstack-captain');
    expect(out).toContain('In Codex, type: $gstack-review');

    const installed = tree(codex);
    setup('--host', 'codex');
    expect(tree(codex)).toEqual(installed);

    rmSync(join(codex, 'boats'), { recursive: true });
    setup('--host', 'codex');
    expect(nameOf(join(codex, 'gstack-captain'))).toBe('captain');
    expect(nameOf(join(codex, 'gstack-review'))).toBe('gstack-review');
  }, 120_000);

  test('their own link called gstack-<name> is never replaced or removed, on or off', () => {
    const { f, codex, sh, setup } = start();
    const mine = join(f.dir, 'dotfiles/captain');
    put(join(mine, 'SKILL.md'), own('captain'));
    put(join(codex, 'README'), '');
    symlinkSync(mine, join(codex, 'gstack-captain'), 'dir');
    expect(setup('--host', 'codex')).toContain('left untouched): gstack-captain\n');
    config(f, 'disabled_skills: captain\n');
    setup('--host', 'codex');
    expect(lstatSync(join(codex, 'gstack-captain')).isSymbolicLink()).toBe(true);
    expect(realpathSync(join(codex, 'gstack-captain'))).toBe(mine);
    const gone = sh('bin/gstack-uninstall', '--force');
    expect(gone.status, gone.out).toBe(0);
    expect(readFileSync(join(codex, 'gstack-captain/SKILL.md'), 'utf8')).toBe(own('captain'));
    expect(readdirSync(codex).sort()).toEqual(['README', 'gstack-captain']);
  }, 120_000);

  test('uninstall removes the renamed one and leaves theirs', () => {
    const { codex, sh, setup } = start('code/gs-main');
    put(join(codex, 'captain/SKILL.md'), own('captain'));
    setup('--host', 'codex');
    expect(nameOf(join(codex, 'gstack-captain'))).toBe('gstack-captain');
    const gone = sh('bin/gstack-uninstall', '--force');
    expect(gone.status, gone.out).toBe(0);
    expect(readdirSync(codex)).toEqual(['captain']);
    expect(readFileSync(join(codex, 'captain/SKILL.md'), 'utf8')).toBe(own('captain'));
  }, 120_000);
});

describe.skipIf(process.platform === 'win32')('a running skill knows the names', () => {
  test('the start block names the renamed skills, and says nothing without one', () => {
    const { f, source, claude, setup } = start();
    const begin = () => spawnSync('bash', [join(source, 'bin/gstack-skill-start'), '--skill', 'office-hours', '--model', 'claude'],
      { cwd: f.home, env: f.env, encoding: 'utf8', timeout: 60_000, input: '' }).stdout;
    setup('--no-prefix');
    expect(begin()).not.toContain('their own skills');
    put(join(claude, 'mine/SKILL.md'), own('mine'));
    rmSync(join(claude, 'captain'), { recursive: true });
    put(join(claude, 'captain/SKILL.md'), own('captain'));
    setup('--no-prefix');
    expect(begin()).toContain('these gstack skills are installed as: gstack-captain.');
  }, 120_000);
});
