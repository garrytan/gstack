import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { listAllPackSkills, loadSkillPacks, resolveSkillPacks } from '../lib/skill-packs';

const ROOT = path.resolve(import.meta.dir, '..');
const REGISTRY_PATH = path.join(ROOT, 'packs', 'skill-packs.json');
const SH_TWIN = path.join(ROOT, 'bin', 'gstack-skill-packs.sh');
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function toInstalledNames(skills: Iterable<string>): string[] {
  return [...skills].map(s => (s === 'ship' ? 'gstack-ship' : s)).sort();
}

function mktemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runShTwin(fnCall: string): { status: number; stdout: string; stderr: string } {
  const r = spawnSync('bash', ['-euo', 'pipefail', '-c', 'source "$1"; ' + fnCall, '_', SH_TWIN, REGISTRY_PATH], {
    encoding: 'utf-8',
    timeout: 15_000,
  });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function makeSetupFixture() {
  const base = mktemp('gstack-packs-setup-');
  const home = path.join(base, 'home');
  const skillsDir = path.join(home, '.claude', 'skills');
  const installDir = path.join(skillsDir, 'gstack');
  const stateRoot = path.join(home, '.gstack');
  fs.mkdirSync(installDir, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });

  const copyFile = (rel: string) => {
    const dst = path.join(installDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(ROOT, rel), dst);
    fs.chmodSync(dst, fs.statSync(path.join(ROOT, rel)).mode);
  };
  const copyDir = (rel: string) => {
    const src = path.join(ROOT, rel);
    if (!fs.existsSync(src)) return;
    fs.cpSync(src, path.join(installDir, rel), { recursive: true });
  };

  for (const rel of ['setup', 'VERSION', 'SKILL.md', 'package.json']) copyFile(rel);
  for (const dir of ['bin', 'packs', 'modules', 'references', 'scripts', 'lib', 'hosts', 'model-overlays']) copyDir(dir);

  for (const binRel of ['browse/dist/browse', 'design/dist/design', 'make-pdf/dist/pdf']) {
    const p = path.join(installDir, binRel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  }
  fs.writeFileSync(path.join(installDir, 'browse/dist/.build-complete'), 'ok\n');
  fs.writeFileSync(path.join(installDir, 'browse/dist/.version'), fs.readFileSync(path.join(ROOT, 'VERSION')));

  const registry = loadSkillPacks(ROOT);
  const allSkills = listAllPackSkills(registry);
  const claudeSkills = new Set<string>();
  for (const skill of allSkills) {
    if (fs.existsSync(path.join(ROOT, skill, 'SKILL.md'))) {
      copyFile(skill + '/SKILL.md');
      claudeSkills.add(skill);
    }
  }

  const foreignDir = path.join(skillsDir, 'my-custom-skill');
  fs.mkdirSync(foreignDir, { recursive: true });
  fs.writeFileSync(path.join(foreignDir, 'SKILL.md'), '---\nname: my-custom-skill\n---\nUser skill\n');

  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    HOME: home,
    GSTACK_HOME: stateRoot,
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_NO_ANALYTICS: '1',
    GSTACK_SKIP_GBRAIN_DETECT: '1',
    GSTACK_SKIP_PLAYWRIGHT: '1',
  };
  delete env.GSTACK_SKILL_PACKS;
  delete env.GSTACK_SKILL_INCLUDES;
  delete env.GSTACK_CAPY;
  delete env.CLAUDE_PLUGIN_ROOT;
  delete env.CLAUDE_PLUGIN_DATA;

  const runSetup = (args: string[] = [], extraEnv: Record<string, string> = {}) =>
    spawnSync('bash', [path.join(installDir, 'setup'), '--host', 'claude', ...args], {
      cwd: installDir,
      encoding: 'utf-8',
      env: { ...env, ...extraEnv },
      timeout: 60_000,
    });

  const runConfig = (args: string[]) =>
    spawnSync('bash', [path.join(installDir, 'bin', 'gstack-config'), ...args], {
      cwd: installDir,
      encoding: 'utf-8',
      env,
      timeout: 30_000,
    });

  const runRelink = () =>
    spawnSync('bash', [path.join(installDir, 'bin', 'gstack-relink')], {
      cwd: installDir,
      encoding: 'utf-8',
      env: { ...env, GSTACK_INSTALL_DIR: installDir, GSTACK_SKILLS_DIR: skillsDir },
      timeout: 30_000,
    });

  const linkedSkills = () =>
    fs.readdirSync(skillsDir)
      .filter(name => name !== 'gstack' && name !== '_gstack-command' && name !== 'my-custom-skill')
      .filter(name => {
        const p = path.join(skillsDir, name);
        return fs.lstatSync(p).isSymbolicLink() || fs.existsSync(path.join(p, 'SKILL.md'));
      })
      .sort();

  return { base, home, skillsDir, installDir, stateRoot, foreignDir, allSkills, claudeSkills, runSetup, runConfig, runRelink, linkedSkills };
}

describe.skipIf(process.platform === 'win32')('bin/gstack-skill-packs.sh parity with lib/skill-packs.ts', () => {
  test('resolves identical enabled sets across core, every opt-in pack, multi-pack, full, and --include', () => {
    const registry = loadSkillPacks(ROOT);
    const cases: Array<{ packs: string; includes: string }> = [
      { packs: '', includes: '' },
      { packs: 'core', includes: '' },
      { packs: 'full', includes: '' },
      ...Object.keys(registry.packs)
        .filter(p => p !== 'core' && p !== 'full')
        .map(p => ({ packs: p, includes: '' })),
      { packs: 'design,ios', includes: '' },
      { packs: 'core', includes: 'codex,retro,gstack-upgrade,/gstack-ship' },
    ];

    for (const c of cases) {
      const ts = resolveSkillPacks({
        packs: c.packs || undefined,
        includes: c.includes || undefined,
        registry,
      });
      const sh = runShTwin('gstack_packs_resolve "$2" ' + JSON.stringify(c.packs) + ' ' + JSON.stringify(c.includes) + ' && printf "%s\n" "$GSTACK_ENABLED_SKILLS"');
      expect(sh.status, sh.stderr).toBe(0);
      const shSet = sh.stdout.trim().split(/\s+/).filter(Boolean).sort();
      expect(shSet, 'packs=' + c.packs + ' includes=' + c.includes).toEqual([...ts.enabledSkills].sort());
    }
  });

  test('rejects unknown pack and unknown --include skill with non-zero status', () => {
    const badPack = runShTwin('gstack_packs_validate_packs "$2" "not-a-pack"');
    expect(badPack.status).not.toBe(0);
    expect(badPack.stderr).toContain('unknown skill pack');

    const badInclude = runShTwin('gstack_packs_validate_includes "$2" "not-a-skill"');
    expect(badInclude.status).not.toBe(0);
    expect(badInclude.stderr).toContain('unknown skill');
  });
});

describe.skipIf(process.platform === 'win32')('./setup skill pack installation, pruning, and persistence', () => {
  test('default ./setup installs Core-10 only, --pack expands, downgrade prunes stale links, and user skills survive', () => {
    const f = makeSetupFixture();
    const core10 = toInstalledNames(resolveSkillPacks({ packs: 'core' }).enabledSkills);

    const r1 = f.runSetup();
    expect(r1.status, r1.stdout + r1.stderr).toBe(0);
    expect(f.linkedSkills()).toEqual(core10);
    expect(fs.existsSync(path.join(f.skillsDir, '_gstack-command'))).toBe(true);
    expect(fs.existsSync(path.join(f.skillsDir, 'design-review'))).toBe(false);
    expect(fs.existsSync(path.join(f.foreignDir, 'SKILL.md'))).toBe(true);

    const r2 = f.runSetup(['--pack', 'design']);
    expect(r2.status, r2.stdout + r2.stderr).toBe(0);
    const expectedDesign = toInstalledNames(resolveSkillPacks({ packs: 'design' }).enabledSkills);
    expect(f.linkedSkills()).toEqual(expectedDesign);
    expect(f.runConfig(['get', 'skill_packs']).stdout.trim()).toBe('design');

    const r3 = f.runSetup(['--pack', 'core', '--include', 'codex']);
    expect(r3.status, r3.stdout + r3.stderr).toBe(0);
    const expectedCodex = toInstalledNames(resolveSkillPacks({ packs: 'core', includes: 'codex' }).enabledSkills);
    expect(f.linkedSkills()).toEqual(expectedCodex);
    expect(f.runConfig(['get', 'skill_includes']).stdout.trim()).toBe('codex');
    expect(fs.existsSync(path.join(f.skillsDir, 'design-review'))).toBe(false);
    expect(fs.existsSync(path.join(f.foreignDir, 'SKILL.md'))).toBe(true);

    const r4 = f.runSetup(['--pack', 'full']);
    expect(r4.status, r4.stdout + r4.stderr).toBe(0);
    // All Claude-host skills (minus any host-unregistered crew skill like captain off Capy) + connect-chrome alias
    const fullLinked = f.linkedSkills();
    expect(fullLinked.length).toBeGreaterThanOrEqual(f.claudeSkills.size);
    expect(fullLinked.length).toBeLessThanOrEqual(f.claudeSkills.size + 1);
    for (const s of ['design-review', 'ios-qa', 'browse', 'codex', 'sync-gbrain', 'connect-chrome']) {
      expect(fs.existsSync(path.join(f.skillsDir, s)), s).toBe(true);
    }

    expect(f.runConfig(['unset', 'skill_includes']).status).toBe(0);
    const r5 = f.runSetup(['--pack', 'core']);
    expect(r5.status, r5.stdout + r5.stderr).toBe(0);
    expect(f.linkedSkills()).toEqual(core10);
    expect(fs.existsSync(path.join(f.skillsDir, 'design-review'))).toBe(false);
    expect(fs.existsSync(path.join(f.skillsDir, 'ios-qa'))).toBe(false);
    expect(fs.existsSync(path.join(f.skillsDir, 'codex'))).toBe(false);
    expect(fs.existsSync(path.join(f.skillsDir, 'connect-chrome'))).toBe(false);
    expect(fs.existsSync(path.join(f.foreignDir, 'SKILL.md'))).toBe(true);
  }, 120_000);

  test('GSTACK_SKILL_PACKS overrides for one run without overwriting saved config, and gstack-relink respects saved config', () => {
    const f = makeSetupFixture();
    const core10 = toInstalledNames(resolveSkillPacks({ packs: 'core' }).enabledSkills);
    const withIos = toInstalledNames(resolveSkillPacks({ packs: 'ios' }).enabledSkills);

    expect(f.runSetup(['--pack', 'core']).status).toBe(0);
    expect(f.runConfig(['get', 'skill_packs']).stdout.trim()).toBe('core');

    const rEnv = f.runSetup([], { GSTACK_SKILL_PACKS: 'ios' });
    expect(rEnv.status, rEnv.stdout + rEnv.stderr).toBe(0);
    expect(f.linkedSkills()).toEqual(withIos);
    expect(f.runConfig(['get', 'skill_packs']).stdout.trim()).toBe('core');

    const rRelink = f.runRelink();
    expect(rRelink.status, rRelink.stdout + rRelink.stderr).toBe(0);
    expect(f.linkedSkills()).toEqual(core10);
    expect(fs.existsSync(path.join(f.skillsDir, 'ios-qa'))).toBe(false);
    expect(fs.existsSync(path.join(f.foreignDir, 'SKILL.md'))).toBe(true);
  }, 120_000);

  test('./setup refuses unknown --pack or --include before touching installed skills', () => {
    const f = makeSetupFixture();
    const badPack = f.runSetup(['--pack', 'does-not-exist']);
    expect(badPack.status).not.toBe(0);
    expect(badPack.stderr).toContain('unknown skill pack');
    expect(f.linkedSkills()).toEqual([]);

    const badInclude = f.runSetup(['--include', 'does-not-exist']);
    expect(badInclude.status).not.toBe(0);
    expect(badInclude.stderr).toContain('unknown skill');
    expect(f.linkedSkills()).toEqual([]);
  }, 60_000);
});
