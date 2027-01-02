/**
 * An upgrade never takes skills away. The core default is for new installs:
 * an install made before skill packs existed keeps the skills it has, anything
 * setup does remove is named, and someone an earlier upgrade already cut down
 * to the core is told once. Exercised through the real ./setup.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { loadSkillPacks } from '../lib/skill-packs';
import { cleanupFixtures, cleanupSeed, makeFixture, makeSource, put, runSetup, type Fixture } from './helpers/install-fixture';

afterEach(cleanupFixtures);
afterAll(cleanupSeed);

type Host = 'claude' | 'codex';
const HOSTS: Host[] = ['claude', 'codex'];
const CORE = loadSkillPacks().packs.core.skills!;
const NOTICE = 'skills-removed-notice';

function sh(f: Fixture, cmd: string[], env: Record<string, string> = {}, cwd = f.home) {
  return spawnSync(cmd[0], cmd.slice(1), { cwd, env: { ...f.env, ...env }, encoding: 'utf8', timeout: 60_000, input: '' });
}

function world(host: Host) {
  const f = makeFixture();
  const src = makeSource(f, join(f.home, host === 'claude' ? '.claude/skills/gstack' : 'gstack'));
  const dir = join(f.home, host === 'claude' ? '.claude/skills' : '.codex/skills');
  const state = join(f.home, '.gstack');
  const entry = (skill: string) => join(dir, host === 'codex' && !skill.startsWith('gstack-') ? `gstack-${skill}` : skill);
  const setup = (...args: string[]) => {
    const r = runSetup(f, join(src, 'setup'), args[0] === '--refresh-registered' ? args : ['--host', host, ...args]);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    return r.stdout + r.stderr;
  };
  const config = (...args: string[]) => sh(f, ['bash', join(src, 'bin/gstack-config'), ...args]).stdout.trim();
  const skills = () => readdirSync(dir)
    .filter(n => !['gstack', '_gstack-command', 'connect-chrome'].includes(n))
    .filter(n => lstatSync(join(dir, n)).isSymbolicLink() || lstatSync(join(dir, n, 'SKILL.md'), { throwIfNoEntry: false }))
    .map(n => n === 'gstack-upgrade' ? n : n.replace(/^gstack-/, '')).sort();
  const installedBy = (version: string) => {
    const file = join(state, 'installs.tsv');
    put(file, readFileSync(file, 'utf8').split('\n').map(l => { const c = l.split('\t'); if (c.length > 6) c[6] = version; return c.join('\t'); }).join('\n'));
  };
  /** The state a release before skill packs leaves: every skill on disk, no saved choice, its version in the registry. */
  const beforePacks = () => {
    setup('--pack', 'full');
    config('unset', 'skill_packs');
    installedBy('1.106.1.0');
  };
  /** gstack-skill-start's block for the notice, or '' when it prints none. */
  const start = (env: Record<string, string> = {}) => {
    const out = sh(f, ['bash', join(src, 'bin/gstack-skill-start'), '--skill', 'review'], { GSTACK_SESSION_KIND: '', CLAUDE_CODE_ENTRYPOINT: 'cli', ...env }).stdout;
    expect(out).toContain('SKILL_START_PROTO');
    return /GSTACK_INSTRUCTION_BEGIN: skills-removed [^\n]*\n([\s\S]*?)GSTACK_INSTRUCTION_END/.exec(out)?.[1] ?? '';
  };
  return { f, src, dir, state, entry, setup, config, skills, installedBy, beforePacks, start };
}
type World = ReturnType<typeof world>;

/** Cut down to the core by the first release with packs; `firstSetup` is when gstack was first set up. */
function lostSkills(w: World, firstSetup: string) {
  w.setup();
  w.installedBy('1.114.0.0');
  rmSync(join(w.state, '.skills-removed-checked'), { force: true });
  const seen = join(w.state, '.welcome-seen');
  put(seen, '');
  utimesSync(seen, new Date(firstSetup), new Date(firstSetup));
}

describe.skipIf(process.platform === 'win32')('bin/gstack-skill-upgrade.sh', () => {
  for (const host of HOSTS) {
    test(`${host}: an install from before skill packs keeps every skill, and a second run changes and says nothing`, () => {
      const w = world(host);
      w.beforePacks();
      const mine = join(w.dir, 'my-own/SKILL.md');
      put(mine, 'mine\n');
      const retired = w.entry('cso');
      if (host === 'claude') { mkdirSync(retired); symlinkSync(join(w.src, 'cso/SKILL.md'), join(retired, 'SKILL.md')); }
      else symlinkSync(join(w.src, '.agents/skills/gstack-cso'), retired);
      const had = w.skills().filter(s => s !== 'cso');
      expect(had.length).toBeGreaterThan(50);

      const out = w.setup('--refresh-registered');
      expect(w.skills()).toEqual(had);
      expect(out).toMatch(/kept the \d+ skills you already had/);
      expect(out).toContain("removed /cso (no longer part of gstack; what to do instead: gstack's docs/cut-skills.md)");
      expect(w.config('get', 'skill_includes').split(',')).toEqual(expect.arrayContaining(['browse', 'design-html']));
      expect(readFileSync(mine, 'utf8')).toBe('mine\n');

      const again = w.setup('--refresh-registered');
      expect(w.skills()).toEqual(had);
      expect(again).not.toMatch(/kept the|removed \/|earlier gstack upgrade/);
      expect(w.start()).toBe('');
    }, 120_000);

    test(`${host}: a skill turned off on purpose stays off, and a user's own skill of the same name is untouched`, () => {
      const w = world(host);
      w.beforePacks();
      w.config('set', 'disabled_skills', 'retro');
      w.setup('--pack', 'full');
      w.config('unset', 'skill_packs');
      w.installedBy('1.106.1.0');
      rmSync(w.entry('browse'), { recursive: true });
      put(join(w.entry('browse'), 'SKILL.md'), '---\nname: browse\n---\nMy own browser notes.\n');

      const out = w.setup('--refresh-registered');
      expect(existsSync(w.entry('retro'))).toBe(false);
      expect(existsSync(w.entry('design-html'))).toBe(true);
      expect(readFileSync(join(w.entry('browse'), 'SKILL.md'), 'utf8')).toContain('My own browser notes.');
      expect(w.config('get', 'skill_includes').split(',')).not.toContain('browse');
      expect(out).not.toMatch(/removed \//);
      expect(w.start()).toBe('');
    }, 120_000);

    test(`${host}: packs chosen during or before the upgrade win, and what they drop is named`, () => {
      const w = world(host);
      w.beforePacks();
      const out = w.setup('--refresh-registered', '--pack', 'design');
      expect(existsSync(w.entry('design-html'))).toBe(true);
      expect(existsSync(w.entry('browse'))).toBe(false);
      expect(out).toMatch(/removed .*\/browse/);
      expect(out).toMatch(/removed .*\/retro/);
      expect(out).not.toMatch(/removed .*\/design-html/);
      expect(out).toContain('--pack full');

      w.installedBy('1.106.1.0');
      w.setup('--refresh-registered');
      expect(existsSync(w.entry('design-html'))).toBe(true);
      expect(existsSync(w.entry('browse'))).toBe(false);
      expect(w.start()).toBe('');
    }, 120_000);
  }

  test('--add-include during the upgrade adds to what was there instead of replacing it', () => {
    const w = world('claude');
    w.beforePacks();
    rmSync(w.entry('retro'), { recursive: true });
    w.setup('--refresh-registered', '--add-include', 'retro');
    expect(w.skills()).toEqual(expect.arrayContaining(['retro', 'browse', 'design-html']));
  }, 120_000);

  test('/ship, whose command changed in place, is named with its new name', () => {
    const w = world('claude');
    w.beforePacks();
    mkdirSync(w.entry('ship'));
    symlinkSync(join(w.src, 'ship/SKILL.md'), join(w.entry('ship'), 'SKILL.md'));
    expect(w.setup('--refresh-registered')).toContain('/ship (it is now /gstack-ship)');
    expect(existsSync(w.entry('ship'))).toBe(false);
    expect(w.setup('--refresh-registered')).not.toContain('it is now');
  }, 120_000);

  test('a harness registration (Hermes) keeps its skills, and names what a chosen pack drops', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.home, 'gstack'));
    const setup = (...args: string[]) => {
      const r = runSetup(f, join(src, 'setup'), args);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      return r.stdout + r.stderr;
    };
    const skills = () => readdirSync(join(f.home, '.hermes/skills/gstack')).filter(n => !n.startsWith('.')).sort();
    setup('--host', 'hermes', '--pack', 'full');
    sh(f, ['bash', join(src, 'bin/gstack-config'), 'unset', 'skill_packs']);
    const ledgers = join(f.home, '.gstack/harness');
    for (const n of readdirSync(ledgers).filter(n => n.endsWith('.ledger'))) {
      const text = readFileSync(join(ledgers, n), 'utf8');
      expect(text).toMatch(/^meta\tversion\t/m);
      put(join(ledgers, n), text.replace(/^meta\tversion\t.*$/m, 'meta\tversion\t1.106.1.0'));
    }
    const had = skills();
    expect(had).toContain('gstack-browse');
    expect(setup('--refresh-registered')).not.toContain('removed: ');
    expect(skills()).toEqual(had);
    expect(setup('-q', '--refresh-registered', '--pack', 'core', '--include', '')).toMatch(/removed .*\/browse, /);
    expect(skills()).not.toContain('gstack-browse');
  }, 180_000);

  for (const harness of ['hermes', 'openclaw']) {
    test(`${harness}: refreshing only that registration keeps its skills and applies --add-include`, () => {
      const f = makeFixture();
      const src = makeSource(f, join(f.home, 'gstack'));
      const setup = (...args: string[]) => {
        const r = runSetup(f, join(src, 'setup'), args);
        expect(r.status, r.stdout + r.stderr).toBe(0);
      };
      const skills = () => [...new Set((readdirSync(join(f.home, `.${harness}/skills`), { recursive: true }) as string[])
        .filter(p => p.endsWith('/SKILL.md')).map(p => p.split('/').at(-2)!.replace(/^gstack-/, '')))].sort();
      setup('--host', harness, '--pack', 'design,browser');
      sh(f, ['bash', join(src, 'bin/gstack-config'), 'unset', 'skill_packs']);
      const ledgers = join(f.home, '.gstack/harness');
      for (const n of readdirSync(ledgers).filter(n => n.endsWith('.ledger'))) {
        put(join(ledgers, n), readFileSync(join(ledgers, n), 'utf8').replace(/^meta\tversion\t.*$/m, 'meta\tversion\t1.106.1.0'));
      }
      const had = skills();
      expect(had).toContain('design-html');
      expect(had).not.toContain('digital-twin');
      setup('--refresh-registered', '--host', harness, '--add-include', 'digital-twin');
      expect(skills()).toEqual([...had, 'digital-twin'].sort());
      expect(existsSync(join(f.home, '.claude/skills'))).toBe(false);
    }, 180_000);
  }

  test('a quiet, unattended upgrade still names a retired skill, and the next skill start passes it on once', () => {
    const w = world('claude');
    w.beforePacks();
    mkdirSync(w.entry('cso'));
    symlinkSync(join(w.src, 'cso/SKILL.md'), join(w.entry('cso'), 'SKILL.md'));
    expect(w.setup('-q', '--refresh-registered')).toContain('/cso');
    expect(w.start()).toContain('/cso');
    expect(w.start()).toBe('');
  }, 120_000);

  test('a saved skill that gstack later retires does not take the other saved skills with it', () => {
    const w = world('claude');
    w.setup('--include', 'retro,browse');
    const file = join(w.state, 'config.yaml');
    put(file, readFileSync(file, 'utf8').replace(/^skill_includes:.*$/m, 'skill_includes: retro,long-gone,browse'));
    w.setup();
    expect(w.skills()).toEqual(expect.arrayContaining(['retro', 'browse']));
    expect(sh(w.f, ['bash', join(w.src, 'bin/gstack-relink')]).status).toBe(0);
    expect(w.skills()).toEqual(expect.arrayContaining(['retro', 'browse']));
    w.setup('--add-include', 'health');
    expect(w.skills()).toEqual(expect.arrayContaining(['retro', 'browse', 'health']));
  }, 120_000);

  test('a new install gets the core, no notice, and a welcome that names only skills it installed', () => {
    const w = world('claude');
    rmSync(join(w.state, 'config.yaml'));
    const out = w.setup();
    expect(w.skills()).toEqual([...CORE, 'gstack-upgrade'].sort());
    const welcome = out.slice(out.indexOf('First move:'), out.indexOf('Run /gstack-upgrade'));
    const named = [...welcome.matchAll(/(?<=\s)\/([a-z-]+)/g)].map(m => m[1]);
    expect(named.length).toBeGreaterThan(1);
    expect(named.filter(n => !w.skills().includes(n))).toEqual([]);
    expect(out).not.toMatch(/kept the|removed \/|earlier gstack upgrade/);
    w.setup();
    expect(w.skills()).toEqual([...CORE, 'gstack-upgrade'].sort());
    expect(existsSync(join(w.state, NOTICE))).toBe(false);
  }, 120_000);
});

describe.skipIf(process.platform === 'win32')('someone an earlier upgrade already cut down is told once', () => {
  for (const host of HOSTS) {
    test(`${host}: the install's git history gives the exact list, and nothing is reinstalled`, () => {
      const w = world(host);
      const git = (...args: string[]) => {
        const r = sh(w.f, ['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {}, w.src);
        expect(r.status, r.stderr).toBe(0);
      };
      git('init', '-q');
      git('add', '-f', 'VERSION', 'setup', 'design-html', 'browse', 'retro', 'review', 'bin/gstack-relink');
      git('commit', '-q', '-m', 'before packs');
      git('add', '-f', 'packs', 'spec');
      git('commit', '-q', '-m', 'packs');
      w.config('set', 'disabled_skills', 'retro');
      lostSkills(w, '2026-11-01T00:00:00Z');

      const out = w.setup('--refresh-registered');
      expect(w.skills()).toEqual([...CORE, 'gstack-upgrade', ...(host === 'codex' ? ['use-when-goal-has-budget-or-spending-limit'] : [])].sort());
      expect(out).not.toMatch(/kept the|removed \/|earlier gstack upgrade/);

      expect(w.start({ GSTACK_SESSION_KIND: 'spawned' })).toBe('');
      const told = w.start();
      expect(told).toContain('An earlier gstack upgrade removed these skills you had: /browse, /design-html.');
      expect(told).toContain(`cd ${w.src.replace(w.f.home, '~')} && ./setup --refresh-registered --pack full`);
      expect(told).not.toMatch(/\/retro|\/spec|\/review/);
      expect(w.start()).toBe('');
      w.setup('--refresh-registered');
      expect(w.start()).toBe('');
    }, 120_000);
  }

  test('without that history it names the design and browser skills as examples', () => {
    const w = world('claude');
    lostSkills(w, '2026-11-01T00:00:00Z');
    w.setup('--refresh-registered');
    const told = w.start();
    expect(told).toContain('such as the design skills (/design-html) and the browser skills (/browse)');
    expect(told).toContain('./setup --refresh-registered --pack full');
    expect(w.start()).toBe('');
  }, 120_000);

  test('nobody else hears it: installed after packs shipped, chose core, or got everything back first', () => {
    const fresh = world('claude');
    lostSkills(fresh, '2026-12-20T00:00:00Z');
    fresh.setup('--refresh-registered');
    expect(fresh.start()).toBe('');

    const chose = world('claude');
    lostSkills(chose, '2026-11-01T00:00:00Z');
    chose.config('set', 'skill_packs', 'core');
    chose.setup('--refresh-registered');
    expect(chose.start()).toBe('');

    const restored = world('claude');
    lostSkills(restored, '2026-11-01T00:00:00Z');
    restored.setup('--refresh-registered');
    expect(existsSync(join(restored.state, NOTICE))).toBe(true);
    restored.setup('--refresh-registered', '--pack', 'full');
    expect(restored.start()).toBe('');
  }, 180_000);
});
