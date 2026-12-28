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
  const names = new Set([...skills].map(s => (s === 'ship' ? 'gstack-ship' : s)));
  names.add('gstack-upgrade');
  return [...names].sort();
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

  test('gstack_packs_merge_includes deduplicates, normalizes leading slashes, and preserves order', () => {
    const merged = runShTwin('gstack_packs_merge_includes "$2" "codex,retro" "/digital-twin,codex, skillify"');
    expect(merged.status, merged.stderr).toBe(0);
    expect(merged.stdout.trim()).toBe('codex,retro,digital-twin,skillify');

    const emptyBase = runShTwin('gstack_packs_merge_includes "$2" "" "digital-twin"');
    expect(emptyBase.status, emptyBase.stderr).toBe(0);
    expect(emptyBase.stdout.trim()).toBe('digital-twin');
  });
});

describe.skipIf(process.platform === 'win32')('./setup skill pack installation, pruning, and persistence', () => {
  test('default ./setup installs core only, --pack expands, downgrade prunes stale links, and user skills survive', () => {
    const f = makeSetupFixture();
    const core10 = toInstalledNames(resolveSkillPacks({ packs: 'core' }).enabledSkills);

    const r1 = f.runSetup();
    expect(r1.status, r1.stdout + r1.stderr).toBe(0);
    expect(f.linkedSkills()).toEqual(core10);
    const brief = path.join(f.skillsDir, 'founder-mode', 'SKILL.md');
    expect(fs.readFileSync(brief, 'utf8')).toEqual(fs.readFileSync(path.join(ROOT, 'founder-mode', 'SKILL.md'), 'utf8'));
    expect(fs.existsSync(path.join(f.skillsDir, '_gstack-command'))).toBe(true);
    expect(fs.existsSync(path.join(f.skillsDir, 'design-html'))).toBe(false);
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
    expect(fs.existsSync(path.join(f.skillsDir, 'design-html'))).toBe(false);
    expect(fs.existsSync(path.join(f.foreignDir, 'SKILL.md'))).toBe(true);

    const r4 = f.runSetup(['--pack', 'full']);
    expect(r4.status, r4.stdout + r4.stderr).toBe(0);
    // All Claude-host skills (minus any host-unregistered crew skill like captain off Capy) + connect-chrome alias
    const fullLinked = f.linkedSkills();
    expect(fullLinked.length).toBeGreaterThanOrEqual(f.claudeSkills.size);
    expect(fullLinked.length).toBeLessThanOrEqual(f.claudeSkills.size + 1);
    for (const s of ['design-html', 'ios-qa', 'browse', 'codex', 'sync-gbrain', 'connect-chrome']) {
      expect(fs.existsSync(path.join(f.skillsDir, s)), s).toBe(true);
    }

    expect(f.runConfig(['unset', 'skill_includes']).status).toBe(0);
    const r5 = f.runSetup(['--pack', 'core']);
    expect(r5.status, r5.stdout + r5.stderr).toBe(0);
    expect(f.linkedSkills()).toEqual(core10);
    expect(fs.existsSync(path.join(f.skillsDir, 'design-html'))).toBe(false);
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

  test('customized legacy Claude skill is backed up (never deleted) and user files survive default core pruning', () => {
    const f = makeSetupFixture();
    const customDir = path.join(f.skillsDir, 'design-html');
    fs.mkdirSync(customDir, { recursive: true });
    const customizedMd = [
      '---',
      'name: design-html',
      '---',
      '<!-- AUTO-GENERATED from design-html/SKILL.md.tmpl — do not edit directly -->',
      '<!-- Regenerate: bun run gen:skill-docs -->',
      '# Custom user edits that must survive upgrade',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(customDir, 'SKILL.md'), customizedMd);
    fs.writeFileSync(path.join(customDir, 'my-notes.md'), 'keep my notes\n');

    // Also test a strongly-owned legacy dir (symlinked SKILL.md, no .gstack-owned) with a user file beside it
    const mixedLinkedDir = path.join(f.skillsDir, 'ios-qa');
    fs.mkdirSync(mixedLinkedDir, { recursive: true });
    fs.symlinkSync(path.join(f.installDir, 'ios-qa', 'SKILL.md'), path.join(mixedLinkedDir, 'SKILL.md'));
    fs.writeFileSync(path.join(mixedLinkedDir, 'local-checklist.md'), 'keep local checklist\n');

    const r = f.runSetup(['--pack', 'core']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    // Customized SKILL.md was removed from active skills AND backed up (never deleted)
    expect(fs.existsSync(path.join(customDir, 'SKILL.md'))).toBe(false);
    expect(fs.readFileSync(path.join(customDir, 'my-notes.md'), 'utf-8')).toBe('keep my notes\n');
    const backupsRoot = path.join(f.stateRoot, 'backups', 'skills');
    expect(fs.existsSync(backupsRoot)).toBe(true);
    const backupDirs = fs.readdirSync(backupsRoot);
    expect(backupDirs.length).toBeGreaterThan(0);
    const backedUp = backupDirs
      .map(d => path.join(backupsRoot, d, 'design-html', 'SKILL.md'))
      .find(p => fs.existsSync(p));
    expect(backedUp).toBeDefined();
    expect(fs.readFileSync(backedUp!, 'utf-8')).toBe(customizedMd);

    // Strongly-owned mixed dir removed only our SKILL.md symlink and preserved user file
    expect(fs.existsSync(path.join(mixedLinkedDir, 'SKILL.md'))).toBe(false);
    expect(fs.readFileSync(path.join(mixedLinkedDir, 'local-checklist.md'), 'utf-8')).toBe('keep local checklist\n');
  }, 120_000);

  test('_prune_host_skill_entry preserves foreign symlinks and user files in mixed real directories on external hosts', () => {
    const tmp = mktemp('gstack-host-prune-');
    const home = path.join(tmp, 'home');
    const stateRoot = path.join(home, '.gstack');
    const gstackDir = path.join(tmp, 'checkout');
    const agentsDir = path.join(gstackDir, '.agents', 'skills');
    const hostSkills = path.join(home, '.codex', 'skills');
    const foreignTarget = path.join(tmp, 'user-custom-skills', 'my-design-html');
    fs.mkdirSync(stateRoot, { recursive: true });
    fs.mkdirSync(hostSkills, { recursive: true });
    fs.mkdirSync(foreignTarget, { recursive: true });
    fs.writeFileSync(path.join(foreignTarget, 'SKILL.md'), '---\nname: my-design-html\n---\nUser foreign skill\n');

    const genBanner = [
      '---',
      'name: gstack-design-html',
      '---',
      '<!-- AUTO-GENERATED from design-html/SKILL.md.tmpl — do not edit directly -->',
      '<!-- Regenerate: bun run gen:skill-docs -->',
      'Generated body\n',
    ].join('\n');
    for (const s of ['gstack-design-html', 'gstack-ios-qa', 'gstack-browse', 'gstack-retro']) {
      fs.mkdirSync(path.join(agentsDir, s, 'sections'), { recursive: true });
      fs.writeFileSync(path.join(agentsDir, s, 'SKILL.md'), genBanner);
      fs.writeFileSync(path.join(agentsDir, s, 'sections', 'preamble.md'), 'lean preamble\n');
    }

    // 1. Foreign symlink -> MUST be preserved
    fs.symlinkSync(foreignTarget, path.join(hostSkills, 'gstack-design-html'));
    // 2. Mixed real directory (unmodified generated SKILL.md + sections + user file) -> user file MUST survive
    fs.mkdirSync(path.join(hostSkills, 'gstack-ios-qa', 'sections'), { recursive: true });
    fs.writeFileSync(path.join(hostSkills, 'gstack-ios-qa', 'SKILL.md'), genBanner);
    fs.writeFileSync(path.join(hostSkills, 'gstack-ios-qa', 'sections', 'preamble.md'), 'lean preamble\n');
    fs.writeFileSync(path.join(hostSkills, 'gstack-ios-qa', 'user-notes.md'), 'important user notes\n');
    // 3. Mixed real directory with CUSTOMIZED generated SKILL.md + user file -> SKILL.md backed up, user file survives
    const editedBanner = genBanner + '# user edit\n';
    fs.mkdirSync(path.join(hostSkills, 'gstack-retro'), { recursive: true });
    fs.writeFileSync(path.join(hostSkills, 'gstack-retro', 'SKILL.md'), editedBanner);
    fs.writeFileSync(path.join(hostSkills, 'gstack-retro', 'extra.txt'), 'keep me\n');
    // 4. Genuine gstack-owned symlink -> MUST be pruned
    fs.symlinkSync(path.join(agentsDir, 'gstack-browse'), path.join(hostSkills, 'gstack-browse'));

    const setupSrc = fs.readFileSync(path.join(ROOT, 'setup'), 'utf-8');
    const extractFn = (name: string) => {
      const start = setupSrc.indexOf(`\n${name}() {`);
      const end = setupSrc.indexOf('\n}\n', start);
      if (start < 0 || end < 0) throw new Error(`Could not locate ${name}() in setup`);
      return setupSrc.slice(start + 1, end + 2);
    };
    // 5. Self-hosted Codex render dir itself (entry == agentsDir/gstack-retro) -> MUST NOT be pruned
    fs.writeFileSync(path.join(agentsDir, 'gstack-retro', 'source-sibling.txt'), 'keep source render\n');

    const script = [
      'set -euo pipefail',
      `source "${path.join(ROOT, 'bin', 'gstack-path-spelling.sh')}"`,
      '_SKILL_BACKUP_ROOT=""',
      '_BACKED_UP_SKILL_MDS=()',
      ...['_gstack_link_target_abs', '_gstack_target_is_ours', '_gstack_generated_header', '_backup_skill_md', '_cleanup_weak_dir', '_prune_host_skill_entry'].map(extractFn),
      `for s in gstack-design-html gstack-ios-qa gstack-retro gstack-browse; do`,
      `  _prune_host_skill_entry "${hostSkills}/$s" "${gstackDir}" "${agentsDir}/$s/SKILL.md"`,
      'done',
      `_prune_host_skill_entry "${agentsDir}/gstack-retro" "${gstackDir}" "${agentsDir}/gstack-retro/SKILL.md"`,
    ].join('\n');
    const r = spawnSync('bash', ['-c', script], {
      encoding: 'utf-8',
      timeout: 30_000,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, GSTACK_STATE_ROOT: stateRoot },
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);

    // Foreign symlink preserved
    expect(fs.lstatSync(path.join(hostSkills, 'gstack-design-html')).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(path.join(hostSkills, 'gstack-design-html'))).toBe(foreignTarget);
    // Mixed real dir: generated files removed, user file preserved
    expect(fs.existsSync(path.join(hostSkills, 'gstack-ios-qa', 'SKILL.md'))).toBe(false);
    expect(fs.existsSync(path.join(hostSkills, 'gstack-ios-qa', 'sections'))).toBe(false);
    expect(fs.readFileSync(path.join(hostSkills, 'gstack-ios-qa', 'user-notes.md'), 'utf-8')).toBe('important user notes\n');
    // Customized generated SKILL.md backed up + user file preserved
    expect(fs.existsSync(path.join(hostSkills, 'gstack-retro', 'SKILL.md'))).toBe(false);
    expect(fs.readFileSync(path.join(hostSkills, 'gstack-retro', 'extra.txt'), 'utf-8')).toBe('keep me\n');
    const backupsRoot = path.join(stateRoot, 'backups', 'skills');
    const backupFound = fs.readdirSync(backupsRoot)
      .map(d => path.join(backupsRoot, d, '.codex_skills', 'gstack-retro', 'SKILL.md'))
      .find(p => fs.existsSync(p));
    expect(backupFound).toBeDefined();
    expect(fs.readFileSync(backupFound!, 'utf-8')).toBe(editedBanner);
    // Genuine gstack symlink pruned
    expect(fs.existsSync(path.join(hostSkills, 'gstack-browse'))).toBe(false);
    // Self-hosted Codex source render dir untouched
    expect(fs.existsSync(path.join(agentsDir, 'gstack-retro', 'SKILL.md'))).toBe(true);
    expect(fs.readFileSync(path.join(agentsDir, 'gstack-retro', 'source-sibling.txt'), 'utf-8')).toBe('keep source render\n');
  }, 60_000);

  test('--refresh-registered forwards --pack/--include and clears inherited GSTACK_SKILL_PACKS/GSTACK_SKILL_INCLUDES env overrides', () => {
    const f = makeSetupFixture();
    expect(f.runSetup().status).toBe(0);

    // Hostile inherited env vars must NOT override explicit --pack / --include on --refresh-registered
    const r1 = f.runSetup(['--refresh-registered', '--pack', 'design', '--include', 'codex'], {
      GSTACK_SKILL_PACKS: 'ios',
      GSTACK_SKILL_INCLUDES: 'retro',
    });
    expect(r1.status, r1.stdout + r1.stderr).toBe(0);
    expect(f.runConfig(['get', 'skill_packs']).stdout.trim()).toBe('design');
    expect(f.runConfig(['get', 'skill_includes']).stdout.trim()).toBe('codex');
    const expectedDesignCodex = toInstalledNames(resolveSkillPacks({ packs: 'design', includes: 'codex' }).enabledSkills);
    expect(f.linkedSkills()).toEqual(expectedDesignCodex);
    expect(fs.existsSync(path.join(f.skillsDir, 'ios-qa'))).toBe(false);
    expect(fs.existsSync(path.join(f.skillsDir, 'retro'))).toBe(false);

    // Plain --refresh-registered also clears stale env vars and honors saved config
    const r2 = f.runSetup(['--refresh-registered'], {
      GSTACK_SKILL_PACKS: 'ios',
      GSTACK_SKILL_INCLUDES: 'retro',
    });
    expect(r2.status, r2.stdout + r2.stderr).toBe(0);
    expect(f.linkedSkills()).toEqual(expectedDesignCodex);
    expect(fs.existsSync(path.join(f.skillsDir, 'ios-qa'))).toBe(false);
  }, 120_000);

  test('create_agents_sidecar and create_cursor_sidecar refresh stale fallback preamble-full.md without clobbering host-rewritten renders', () => {
    const tmp = mktemp('gstack-sidecar-refresh-');
    const src = path.join(tmp, 'src');
    fs.mkdirSync(path.join(src, 'references'), { recursive: true });
    fs.mkdirSync(path.join(src, '.agents', 'skills', 'gstack', 'references'), { recursive: true });
    fs.mkdirSync(path.join(src, '.cursor', 'skills', 'gstack', 'references'), { recursive: true });
    fs.writeFileSync(path.join(src, 'references', 'preamble-full.md'), 'NEW CLAUDE FULL (~/.claude/skills/gstack)\n');
    // Stale fallback copies containing ~/.claude/skills/gstack
    fs.writeFileSync(path.join(src, '.agents', 'skills', 'gstack', 'references', 'preamble-full.md'), 'OLD STALE (~/.claude/skills/gstack)\n');
    fs.writeFileSync(path.join(src, '.cursor', 'skills', 'gstack', 'references', 'preamble-full.md'), 'OLD STALE (~/.claude/skills/gstack)\n');

    const setupSrc = fs.readFileSync(path.join(ROOT, 'setup'), 'utf-8');
    const extractFn = (name: string) => {
      const start = setupSrc.indexOf(`\n${name}() {`);
      const end = setupSrc.indexOf('\n}\n', start);
      if (start < 0 || end < 0) throw new Error(`Could not locate ${name}() in setup`);
      return setupSrc.slice(start + 1, end + 2);
    };
    const helpers = ['_link_or_copy', '_link_runtime_dists', '_sidecar_root_user_owned', '_gstack_generated_header', 'create_agents_sidecar', 'create_cursor_sidecar'].map(extractFn).join('\n');
    const runSidecars = () => spawnSync('bash', ['-c', `set -euo pipefail\nIS_WINDOWS=0\nSOURCE_GSTACK_DIR="${src}"\n${helpers}\ncreate_agents_sidecar "${src}"\ncreate_cursor_sidecar "${src}"`], {
      encoding: 'utf-8', timeout: 30_000, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmp },
    });

    // Stale fallback copies are refreshed
    const r1 = runSidecars();
    expect(r1.status, r1.stdout + r1.stderr).toBe(0);
    expect(fs.readFileSync(path.join(src, '.agents', 'skills', 'gstack', 'references', 'preamble-full.md'), 'utf-8')).toBe('NEW CLAUDE FULL (~/.claude/skills/gstack)\n');
    expect(fs.readFileSync(path.join(src, '.cursor', 'skills', 'gstack', 'references', 'preamble-full.md'), 'utf-8')).toBe('NEW CLAUDE FULL (~/.claude/skills/gstack)\n');

    // Host-rewritten copies (no ~/.claude/skills/gstack) are preserved untouched
    fs.writeFileSync(path.join(src, '.agents', 'skills', 'gstack', 'references', 'preamble-full.md'), 'CODEX REWRITTEN (~/.codex/skills/gstack)\n');
    fs.writeFileSync(path.join(src, '.cursor', 'skills', 'gstack', 'references', 'preamble-full.md'), 'CURSOR REWRITTEN (~/.cursor/skills/gstack)\n');
    const r2 = runSidecars();
    expect(r2.status, r2.stdout + r2.stderr).toBe(0);
    expect(fs.readFileSync(path.join(src, '.agents', 'skills', 'gstack', 'references', 'preamble-full.md'), 'utf-8')).toBe('CODEX REWRITTEN (~/.codex/skills/gstack)\n');
    expect(fs.readFileSync(path.join(src, '.cursor', 'skills', 'gstack', 'references', 'preamble-full.md'), 'utf-8')).toBe('CURSOR REWRITTEN (~/.cursor/skills/gstack)\n');
  }, 60_000);

  test('migrating browser pack to Core backs up edited connect-chrome/SKILL.md and preserves sibling user files', () => {
    const f = makeSetupFixture();
    const r1 = f.runSetup(['--no-prefix', '--pack', 'browser']);
    expect(r1.status, r1.stdout + r1.stderr).toBe(0);
    const aliasDir = path.join(f.skillsDir, 'connect-chrome');
    const aliasMd = path.join(aliasDir, 'SKILL.md');
    expect(fs.existsSync(aliasMd)).toBe(true);
    expect(fs.existsSync(path.join(aliasDir, '.gstack-owned'))).toBe(true);

    const customized = '<!-- AUTO-GENERATED from open-gstack-browser/SKILL.md.tmpl -->\n<!-- Regenerate: bun run gen:skill-docs -->\n---\nname: connect-chrome\n---\n# My custom connect-chrome notes\n';
    fs.writeFileSync(aliasMd, customized);
    const sibling = path.join(aliasDir, 'my-notes.md');
    fs.writeFileSync(sibling, 'keep my browser profile notes\n');

    const r2 = f.runSetup(['--no-prefix', '--pack', 'core']);
    expect(r2.status, r2.stdout + r2.stderr).toBe(0);
    expect(fs.existsSync(aliasMd)).toBe(false);
    expect(fs.existsSync(sibling)).toBe(true);
    expect(fs.readFileSync(sibling, 'utf-8')).toBe('keep my browser profile notes\n');

    const backupRoot = path.join(f.stateRoot, 'backups', 'skills');
    expect(fs.existsSync(backupRoot)).toBe(true);
    const backupRuns = fs.readdirSync(backupRoot);
    expect(backupRuns.length).toBeGreaterThanOrEqual(1);
    const backedUp = path.join(backupRoot, backupRuns[0], 'connect-chrome', 'SKILL.md');
    expect(fs.existsSync(backedUp)).toBe(true);
    expect(fs.readFileSync(backedUp, 'utf-8')).toBe(customized);
  }, 120_000);

  test('switching flat full install to prefixed Core preserves user sibling files inside omitted marked skill dirs', () => {
    const f = makeSetupFixture();
    const r1 = f.runSetup(['--no-prefix', '--pack', 'full']);
    expect(r1.status, r1.stdout + r1.stderr).toBe(0);
    const retroDir = path.join(f.skillsDir, 'retro');
    expect(fs.existsSync(path.join(retroDir, '.gstack-owned'))).toBe(true);
    const userNote = path.join(retroDir, 'team-notes.md');
    fs.writeFileSync(userNote, 'keep retro team notes\n');

    const r2 = f.runSetup(['--prefix', '--pack', 'core']);
    expect(r2.status, r2.stdout + r2.stderr).toBe(0);
    expect(fs.existsSync(path.join(retroDir, 'SKILL.md'))).toBe(false);
    expect(fs.existsSync(userNote)).toBe(true);
    expect(fs.readFileSync(userNote, 'utf-8')).toBe('keep retro team notes\n');
  }, 120_000);

  test('gstack-config set skill_packs core (via bin/gstack-relink) preserves user sibling files in .gstack-owned dirs', () => {
    const f = makeSetupFixture();
    const r1 = f.runSetup(['--no-prefix', '--pack', 'full']);
    expect(r1.status, r1.stdout + r1.stderr).toBe(0);
    const retroDir = path.join(f.skillsDir, 'retro');
    expect(fs.existsSync(path.join(retroDir, '.gstack-owned'))).toBe(true);
    const checklist = path.join(retroDir, 'local-checklist.md');
    fs.writeFileSync(checklist, 'never delete user checklist\n');

    const r2 = f.runConfig(['set', 'skill_packs', 'core']);
    expect(r2.status, r2.stdout + r2.stderr).toBe(0);
    expect(fs.existsSync(path.join(retroDir, 'SKILL.md'))).toBe(false);
    expect(fs.existsSync(checklist)).toBe(true);
    expect(fs.readFileSync(checklist, 'utf-8')).toBe('never delete user checklist\n');
  }, 120_000);

  test('gstack-config set skill_includes retro links sections/ runtime assets onto a fresh Core install', () => {
    const f = makeSetupFixture();
    fs.cpSync(path.join(ROOT, 'retro', 'sections'), path.join(f.installDir, 'retro', 'sections'), { recursive: true });
    expect(f.runSetup(['--no-prefix']).status).toBe(0);
    expect(fs.existsSync(path.join(f.skillsDir, 'retro'))).toBe(false);

    const r = f.runConfig(['set', 'skill_includes', 'retro']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.existsSync(path.join(f.skillsDir, 'retro', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(f.skillsDir, 'retro', 'sections', 'report-format.md'))).toBe(true);
  }, 120_000);

  test('_link_runtime_dists copies scripts/external-skill-names.ts so copied host runtimes can run gstack-harness', () => {
    const tmp = mktemp('gstack-runtime-copy-');
    const dst = path.join(tmp, 'copied-runtime');
    fs.mkdirSync(dst, { recursive: true });
    fs.cpSync(path.join(ROOT, 'bin'), path.join(dst, 'bin'), { recursive: true });
    fs.cpSync(path.join(ROOT, 'lib'), path.join(dst, 'lib'), { recursive: true });
    const setupSrc = fs.readFileSync(path.join(ROOT, 'setup'), 'utf-8');
    const extractFn = (name: string) => {
      const start = setupSrc.indexOf(`\n${name}() {`);
      const end = setupSrc.indexOf('\n}\n', start);
      if (start < 0 || end < 0) throw new Error(`Could not locate ${name}() in setup`);
      return setupSrc.slice(start + 1, end + 2);
    };
    const script = [
      'set -euo pipefail',
      'IS_WINDOWS=1',
      '_link_or_copy() { rm -rf "$2"; cp -R "$1" "$2"; }',
      extractFn('_link_runtime_dists'),
      `_link_runtime_dists "${ROOT}" "${dst}"`,
    ].join('\n');
    const copyRes = spawnSync('bash', ['-c', script], { encoding: 'utf-8', timeout: 30_000 });
    expect(copyRes.status, copyRes.stdout + copyRes.stderr).toBe(0);
    expect(fs.existsSync(path.join(dst, 'scripts', 'external-skill-names.ts'))).toBe(true);

    const runHarness = spawnSync(process.execPath, ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', path.join(dst, 'bin', 'gstack-harness'), 'status', '--no-check'], {
      encoding: 'utf-8',
      timeout: 30_000,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: path.join(tmp, 'home'), GSTACK_STATE_ROOT: path.join(tmp, 'state') },
    });
    expect(runHarness.status, runHarness.stdout + runHarness.stderr).toBe(0);
  }, 60_000);

  // Value: protects=an upgrade takes the removed /qa out of the .agents sidecar, so Codex cannot still find it, without losing a user's file;
  //   fails_when=the old link or the Windows copy stays, or a link or edited SKILL.md that is not gstack's is deleted;
  //   why_new=the sidecar's own cleanup has no other test; seam=setup's real functions, sourced alone; no_claim=native Windows
  test('create_agents_sidecar drops the /qa folder older versions put there and nothing of the user\'s', () => {
    const tmp = mktemp('gstack-sidecar-qa-');
    const src = path.join(tmp, 'gstack');
    fs.mkdirSync(path.join(src, 'review'), { recursive: true });
    const setupSrc = fs.readFileSync(path.join(ROOT, 'setup'), 'utf-8');
    const extractFn = (name: string) => {
      const start = setupSrc.indexOf(`\n${name}() {`);
      const end = setupSrc.indexOf('\n}\n', start);
      if (start < 0 || end < 0) throw new Error(`Could not locate ${name}() in setup`);
      return setupSrc.slice(start + 1, end + 2);
    };
    const run = (repo: string, windows: 0 | 1) => {
      const r = spawnSync('bash', ['-c', [
        'set -euo pipefail',
        `source "${path.join(ROOT, 'bin', 'gstack-path-spelling.sh')}"`,
        `SOURCE_GSTACK_DIR="${src}"`, `GSTACK_STATE_ROOT="${path.join(tmp, 'state')}"`, `IS_WINDOWS=${windows}`,
        '_sidecar_root_user_owned() { return 1; }', '_link_or_copy() { :; }', '_link_runtime_dists() { :; }',
        `_backup_skill_md() { mkdir -p "${tmp}/backup/$2" && mv "$1" "${tmp}/backup/$2/SKILL.md"; }`,
        ...['_gstack_link_target_abs', '_gstack_target_is_ours', '_gstack_generated_header', '_cleanup_weak_dir', 'create_agents_sidecar'].map(extractFn),
        `create_agents_sidecar "${repo}"`,
      ].join('\n')], { encoding: 'utf-8', timeout: 30_000 });
      expect(r.status, r.stdout + r.stderr).toBe(0);
    };
    const sidecarQa = (name: string) => {
      const repo = path.join(tmp, name);
      fs.mkdirSync(path.join(repo, '.agents/skills/gstack'), { recursive: true });
      return { repo, qa: path.join(repo, '.agents/skills/gstack/qa') };
    };

    const ours = sidecarQa('ours');
    fs.symlinkSync(path.join(src, 'qa'), ours.qa);
    run(ours.repo, 0);
    expect(fs.lstatSync(ours.qa, { throwIfNoEntry: false })).toBeUndefined();
    run(ours.repo, 0);

    const theirs = sidecarQa('theirs');
    fs.mkdirSync(path.join(tmp, 'my-qa'));
    fs.symlinkSync(path.join(tmp, 'my-qa'), theirs.qa);
    run(theirs.repo, 0);
    expect(fs.readlinkSync(theirs.qa)).toBe(path.join(tmp, 'my-qa'));

    const copied = sidecarQa('copied');
    fs.mkdirSync(copied.qa);
    const edited = '<!-- AUTO-GENERATED from SKILL.md.tmpl — do not edit directly -->\n<!-- Regenerate: bun run gen:skill-docs -->\nedited\n';
    fs.writeFileSync(path.join(copied.qa, 'SKILL.md'), edited);
    fs.writeFileSync(path.join(copied.qa, 'notes.md'), 'mine\n');
    run(copied.repo, 1);
    expect(fs.readdirSync(copied.qa)).toEqual(['notes.md']);
    expect(fs.readFileSync(path.join(tmp, 'backup/sidecar_qa/SKILL.md'), 'utf-8')).toBe(edited);

    const own = sidecarQa('own');
    fs.mkdirSync(own.qa);
    fs.writeFileSync(path.join(own.qa, 'SKILL.md'), 'my own\n');
    run(own.repo, 1);
    expect(fs.readFileSync(path.join(own.qa, 'SKILL.md'), 'utf-8')).toBe('my own\n');

    const linked = sidecarQa('linked');
    fs.mkdirSync(linked.qa);
    fs.writeFileSync(path.join(tmp, 'my-qa/SKILL.md'), edited);
    fs.symlinkSync(path.join(tmp, 'my-qa/SKILL.md'), path.join(linked.qa, 'SKILL.md'));
    run(linked.repo, 0);
    expect(fs.readlinkSync(path.join(linked.qa, 'SKILL.md'))).toBe(path.join(tmp, 'my-qa/SKILL.md'));
  }, 30_000);

  test('create_agents_sidecar never unlinks tracked references/preamble-full.md on self-hosted layout', () => {
    const tmp = mktemp('gstack-self-sidecar-');
    const src = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(src, 'references'), { recursive: true });
    const trackedRef = path.join(src, 'references', 'preamble-full.md');
    const original = '# full preamble\nUses ~/.claude/skills/gstack/bin/gstack-paths\nlocal note\n';
    fs.writeFileSync(trackedRef, original);

    const setupSrc = fs.readFileSync(path.join(ROOT, 'setup'), 'utf-8');
    const extractFn = (name: string) => {
      const start = setupSrc.indexOf(`\n${name}() {`);
      const end = setupSrc.indexOf('\n}\n', start);
      if (start < 0 || end < 0) throw new Error(`Could not locate ${name}() in setup`);
      return setupSrc.slice(start + 1, end + 2);
    };
    const script = [
      'set -euo pipefail',
      `source "${path.join(ROOT, 'bin', 'gstack-path-spelling.sh')}"`,
      `SOURCE_GSTACK_DIR="${src}"`,
      'IS_WINDOWS=0',
      '_sidecar_root_user_owned() { return 1; }',
      '_link_or_copy() { :; }',
      '_link_runtime_dists() { :; }',
      extractFn('create_agents_sidecar'),
      `create_agents_sidecar "${src}"`,
    ].join('\n');
    const r = spawnSync('bash', ['-c', script], { encoding: 'utf-8', timeout: 30_000 });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.existsSync(trackedRef)).toBe(true);
    expect(fs.readFileSync(trackedRef, 'utf-8')).toBe(original);
  }, 30_000);

  test('bin/gstack-capy-install gates --pack full on ./setup supporting --pack', () => {
    const src = fs.readFileSync(path.join(ROOT, 'bin', 'gstack-capy-install'), 'utf-8');
    expect(src).toContain(`grep -q -- '--pack' ./setup`);
    expect(src).not.toMatch(/^\s*\.\/setup --host claude --no-prefix --pack full\b/m);
  });

  test('./setup --add-include merges into saved skill_includes without clobbering saved skill_packs or prior includes', () => {
    const f = makeSetupFixture();
    // Copy digital-twin references/ so we also prove opt-in install links skill assets.
    fs.cpSync(path.join(ROOT, 'digital-twin', 'references'), path.join(f.installDir, 'digital-twin', 'references'), { recursive: true });

    const r1 = f.runSetup(['--pack', 'design', '--include', 'codex']);
    expect(r1.status, r1.stdout + r1.stderr).toBe(0);
    expect(f.runConfig(['get', 'skill_packs']).stdout.trim()).toBe('design');
    expect(f.runConfig(['get', 'skill_includes']).stdout.trim()).toBe('codex');
    expect(fs.existsSync(path.join(f.skillsDir, 'digital-twin'))).toBe(false);

    // Unknown --add-include fails before mutating config or links.
    const bad = f.runSetup(['--add-include', 'not-a-real-skill']);
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain('unknown skill');
    expect(f.runConfig(['get', 'skill_includes']).stdout.trim()).toBe('codex');

    // Additive --add-include keeps pack=design and prior include=codex while adding digital-twin.
    const r2 = f.runSetup(['--add-include', 'digital-twin']);
    expect(r2.status, r2.stdout + r2.stderr).toBe(0);
    expect(f.runConfig(['get', 'skill_packs']).stdout.trim()).toBe('design');
    expect(f.runConfig(['get', 'skill_includes']).stdout.trim()).toBe('codex,digital-twin');
    const expected = toInstalledNames(resolveSkillPacks({ packs: 'design', includes: 'codex,digital-twin' }).enabledSkills);
    expect(f.linkedSkills()).toEqual(expected);
    expect(fs.existsSync(path.join(f.skillsDir, 'digital-twin', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(f.skillsDir, 'design-html', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(f.skillsDir, 'codex', 'SKILL.md'))).toBe(true);

    // Re-running with duplicate --add-include stays deduplicated and idempotent.
    const r3 = f.runSetup(['--add-include', 'digital-twin,retro']);
    expect(r3.status, r3.stdout + r3.stderr).toBe(0);
    expect(f.runConfig(['get', 'skill_includes']).stdout.trim()).toBe('codex,digital-twin,retro');
    expect(fs.existsSync(path.join(f.skillsDir, 'retro', 'SKILL.md'))).toBe(true);
  }, 120_000);

  test('./setup --host codex --add-include digital-twin preserves saved packs and installs gstack-digital-twin', () => {
    const f = makeSetupFixture();
    // Copy SKILL.md.tmpl markers so _prune_stale_generated recognizes active skills.
    for (const skill of f.allSkills) {
      const tmplSrc = path.join(ROOT, skill, 'SKILL.md.tmpl');
      if (fs.existsSync(tmplSrc)) {
        const dst = path.join(f.installDir, skill, 'SKILL.md.tmpl');
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(tmplSrc, dst);
      }
    }
    const codexAgents = path.join(f.installDir, '.agents', 'skills');
    const gen = spawnSync(
      process.execPath,
      ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', 'run', 'scripts/gen-skill-docs.ts', '--host', 'codex', '--out-dir', f.installDir],
      { cwd: ROOT, encoding: 'utf-8', timeout: 120_000 },
    );
    expect(gen.status, gen.stderr || gen.stdout).toBe(0);
    expect(fs.existsSync(path.join(codexAgents, 'gstack-digital-twin', 'SKILL.md'))).toBe(true);

    const fakeBin = path.join(f.base, 'fake-bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    const fakeBun = path.join(fakeBin, 'bun');
    fs.writeFileSync(
      fakeBun,
      [
        '#!/usr/bin/env bash',
        'case "$*" in',
        '  *install*) exit 0 ;;',
        '  *gen:skill-docs*) exit 0 ;;',
        '  *) exec "' + process.execPath + '" "$@" ;;',
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    const envCodex: Record<string, string> = {
      ...(process.env as Record<string, string>),
      PATH: fakeBin + ':' + (process.env.PATH ?? '/usr/bin:/bin'),
      HOME: f.home,
      GSTACK_HOME: f.stateRoot,
      GSTACK_STATE_ROOT: f.stateRoot,
      GSTACK_NO_ANALYTICS: '1',
      GSTACK_SKIP_GBRAIN_DETECT: '1',
      GSTACK_SKIP_PLAYWRIGHT: '1',
    };
    delete envCodex.GSTACK_SKILL_PACKS;
    delete envCodex.GSTACK_SKILL_INCLUDES;
    delete envCodex.GSTACK_CAPY;
    delete envCodex.CLAUDE_PLUGIN_ROOT;
    delete envCodex.CLAUDE_PLUGIN_DATA;
    delete envCodex.CODEX_HOME;

    const runCodex = (args: string[]) =>
      spawnSync('bash', [path.join(f.installDir, 'setup'), '--host', 'codex', ...args], {
        cwd: f.installDir,
        encoding: 'utf-8',
        env: envCodex,
        timeout: 60_000,
      });

    const c1 = runCodex(['--pack', 'core', '--include', 'retro']);
    expect(c1.status, c1.stdout + c1.stderr).toBe(0);
    const codexSkillsDir = path.join(f.home, '.codex', 'skills');
    expect(fs.existsSync(path.join(codexSkillsDir, 'gstack-retro', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(codexSkillsDir, 'gstack-digital-twin', 'SKILL.md'))).toBe(false);

    const c2 = runCodex(['--add-include', 'digital-twin']);
    expect(c2.status, c2.stdout + c2.stderr).toBe(0);
    expect(f.runConfig(['get', 'skill_includes']).stdout.trim()).toBe('retro,digital-twin');
    expect(fs.existsSync(path.join(codexSkillsDir, 'gstack-retro', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(codexSkillsDir, 'gstack-digital-twin', 'SKILL.md'))).toBe(true);
  }, 120_000);

  test('/office-hours handoff filters offers by installed availability across core, --add-include plan-design-review, and design pack', () => {
    const f = makeSetupFixture();
    const handoff = fs.readFileSync(path.join(ROOT, 'office-hours', 'sections', 'design-and-handoff.md'), 'utf-8');
    const nextSkillSection = handoff.slice(
      handoff.indexOf('### Next-skill recommendations'),
      handoff.indexOf('## Before telemetry:'),
    );

    // core installs plan-eng-review and plan-ceo-review, NOT plan-design-review.
    const rCore = f.runSetup();
    expect(rCore.status, rCore.stdout + rCore.stderr).toBe(0);
    expect(f.linkedSkills()).toContain('plan-eng-review');
    expect(f.linkedSkills()).toContain('plan-ceo-review');
    expect(f.linkedSkills()).not.toContain('plan-design-review');

    // Rendered handoff prose gates offers on installed availability, provides installed alternatives,
    // and offers --add-include plan-design-review without replacing saved packs.
    expect(nextSkillSection).toContain('Filter by installed availability first.');
    expect(nextSkillSection).toContain('never offer to launch or invoke a skill');
    expect(nextSkillSection).toContain('./setup --add-include plan-design-review');
    expect(nextSkillSection).toContain('without replacing');
    expect(nextSkillSection).not.toContain('--pack design');
    expect(nextSkillSection).toContain('On "Not now"');
    expect(nextSkillSection).toMatch(/visual\/UX-heavy.*if `\/plan-design-review` is installed.*Otherwise.*\/plan-eng-review/);
    expect(nextSkillSection).toContain('C) Run /plan-design-review now (only when `/plan-design-review` is installed');

    // Saving a non-default pack (ops) and running --add-include plan-design-review installs
    // plan-design-review without replacing the saved ops pack.
    const rOps = f.runSetup(['--pack', 'ops']);
    expect(rOps.status, rOps.stdout + rOps.stderr).toBe(0);
    expect(f.runConfig(['get', 'skill_packs']).stdout.trim()).toBe('ops');
    expect(f.linkedSkills()).not.toContain('plan-design-review');

    const rAdd = f.runSetup(['--add-include', 'plan-design-review']);
    expect(rAdd.status, rAdd.stdout + rAdd.stderr).toBe(0);
    expect(f.runConfig(['get', 'skill_packs']).stdout.trim()).toBe('ops');
    expect(f.runConfig(['get', 'skill_includes']).stdout.trim()).toBe('plan-design-review');
    expect(f.linkedSkills()).toContain('plan-design-review');
    expect(f.linkedSkills()).toContain('retro');

    // Installing the design pack enables plan-design-review alongside core's plan-eng-review and plan-ceo-review.
    expect(f.runConfig(['unset', 'skill_includes']).status).toBe(0);
    const rDesign = f.runSetup(['--pack', 'design']);
    expect(rDesign.status, rDesign.stdout + rDesign.stderr).toBe(0);
    for (const offeredSkill of ['plan-eng-review', 'plan-ceo-review', 'plan-design-review']) {
      expect(f.linkedSkills(), offeredSkill).toContain(offeredSkill);
    }
  }, 120_000);

  function makeCodexRunner(f: ReturnType<typeof makeSetupFixture>) {
    const gen = spawnSync(
      process.execPath,
      ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', 'run', 'scripts/gen-skill-docs.ts', '--host', 'codex', '--out-dir', f.installDir],
      { cwd: ROOT, encoding: 'utf-8', timeout: 120_000 },
    );
    expect(gen.status, gen.stderr || gen.stdout).toBe(0);

    const fakeBin = path.join(f.base, 'fake-bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(
      path.join(fakeBin, 'bun'),
      [
        '#!/usr/bin/env bash',
        'case "$*" in',
        '  *install*) exit 0 ;;',
        '  *gen:skill-docs*) exit 0 ;;',
        '  *) exec "' + process.execPath + '" --no-env-file --config=/dev/null --tsconfig-override=/dev/null "$@" ;;',
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    const envCodex: Record<string, string> = {
      ...(process.env as Record<string, string>),
      PATH: fakeBin + ':' + (process.env.PATH ?? '/usr/bin:/bin'),
      HOME: f.home,
      GSTACK_HOME: f.stateRoot,
      GSTACK_STATE_ROOT: f.stateRoot,
      GSTACK_NO_ANALYTICS: '1',
      GSTACK_SKIP_GBRAIN_DETECT: '1',
      GSTACK_SKIP_PLAYWRIGHT: '1',
    };
    delete envCodex.GSTACK_SKILL_PACKS;
    delete envCodex.GSTACK_SKILL_INCLUDES;
    delete envCodex.GSTACK_CAPY;
    delete envCodex.CLAUDE_PLUGIN_ROOT;
    delete envCodex.CLAUDE_PLUGIN_DATA;
    delete envCodex.CODEX_HOME;
    delete envCodex.GSTACK_ROOT;

    const runCodex = (args: string[]) =>
      spawnSync('bash', [path.join(f.installDir, 'setup'), '--host', 'codex', ...args], {
        cwd: f.installDir,
        encoding: 'utf-8',
        env: envCodex,
        timeout: 60_000,
      });

    return { envCodex, runCodex, codexSkillsDir: path.join(f.home, '.codex', 'skills') };
  }

  test('/plan-ceo-review and /plan-eng-review next-step menus gate /plan-design-review on installed availability across Claude and Codex', () => {
    const f = makeSetupFixture();
    for (const skill of f.allSkills) {
      const tmplSrc = path.join(ROOT, skill, 'SKILL.md.tmpl');
      if (fs.existsSync(tmplSrc)) {
        const dst = path.join(f.installDir, skill, 'SKILL.md.tmpl');
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(tmplSrc, dst);
      }
      const secSrc = path.join(ROOT, skill, 'sections');
      if (fs.existsSync(secSrc)) {
        fs.cpSync(secSrc, path.join(f.installDir, skill, 'sections'), { recursive: true });
      }
    }

    const extractNextSteps = (filePath: string) => {
      const text = fs.readFileSync(filePath, 'utf-8');
      const start = text.indexOf('## Next Steps — Review Chaining');
      expect(start, filePath).toBeGreaterThan(-1);
      const rest = text.slice(start);
      const nextHeading = rest.indexOf('\n## ', 1);
      return nextHeading > -1 ? rest.slice(0, nextHeading) : rest;
    };

    // 1. Claude core: plan-ceo-review and plan-eng-review installed, plan-design-review absent.
    const rCore = f.runSetup(['--no-plan-tune-hooks']);
    expect(rCore.status, rCore.stdout + rCore.stderr).toBe(0);
    expect(f.linkedSkills()).toContain('plan-ceo-review');
    expect(f.linkedSkills()).toContain('plan-eng-review');
    expect(f.linkedSkills()).not.toContain('plan-design-review');
    expect(fs.existsSync(path.join(f.skillsDir, 'plan-design-review', 'SKILL.md'))).toBe(false);

    for (const skill of ['plan-ceo-review', 'plan-eng-review']) {
      const installedSec = path.join(f.skillsDir, skill, 'sections', 'review-sections.md');
      expect(fs.existsSync(installedSec), installedSec).toBe(true);
      const nextSteps = extractNextSteps(installedSec).replace(/\s+/g, ' ');
      expect(nextSteps, skill).toContain('Filter by installed availability first.');
      expect(nextSteps, skill).toContain('./setup --add-include plan-design-review');
      expect(nextSteps, skill).toContain('without replacing saved packs');
      expect(nextSteps, skill).toContain('`/plan-design-review` is installed');
      expect(nextSteps, skill).toContain('fewer than 2 options remain');
      expect(nextSteps, skill).toContain('skip AskUserQuestion');
      expect(nextSteps, skill).not.toContain('--pack design');
      expect(nextSteps, skill).not.toContain('--host codex');
      if (skill === 'plan-ceo-review') {
        const fullText = fs.readFileSync(installedSec, 'utf-8').replace(/\s+/g, ' ');
        expect(fullText, skill + ' Section 11').toContain('significant UI scope and `/plan-design-review` is installed');
      }
    }

    // 2. Claude single-skill opt-in enables plan-design-review alongside core.
    const rAdd = f.runSetup(['--add-include', 'plan-design-review', '--no-plan-tune-hooks']);
    expect(rAdd.status, rAdd.stdout + rAdd.stderr).toBe(0);
    expect(fs.existsSync(path.join(f.skillsDir, 'plan-design-review', 'SKILL.md'))).toBe(true);
    expect(f.linkedSkills()).toContain('plan-ceo-review');
    expect(f.linkedSkills()).toContain('plan-eng-review');

    // 3. Codex core and single-skill opt-in (generate Codex renders after Claude pruning).
    const { runCodex, codexSkillsDir } = makeCodexRunner(f);
    const cCore = runCodex(['--pack', 'core', '--include', '', '--no-plan-tune-hooks']);
    expect(cCore.status, cCore.stdout + cCore.stderr).toBe(0);
    expect(fs.existsSync(path.join(codexSkillsDir, 'gstack-plan-design-review', 'SKILL.md'))).toBe(false);

    for (const skill of ['gstack-plan-ceo-review', 'gstack-plan-eng-review']) {
      const installedSec = path.join(codexSkillsDir, skill, 'sections', 'review-sections.md');
      expect(fs.existsSync(installedSec), installedSec).toBe(true);
      const nextSteps = extractNextSteps(installedSec).replace(/\s+/g, ' ');
      expect(nextSteps, skill).toContain('Filter by installed availability first.');
      expect(nextSteps, skill).toContain('./setup --host codex --add-include plan-design-review');
      expect(nextSteps, skill).toContain('without replacing saved packs');
      expect(nextSteps, skill).toContain('`/plan-design-review` is installed');
      expect(nextSteps, skill).toContain('fewer than 2 options remain');
      expect(nextSteps, skill).toContain('skip AskUserQuestion');
      expect(nextSteps, skill).not.toContain('--pack design');
      if (skill === 'gstack-plan-ceo-review') {
        const fullText = fs.readFileSync(installedSec, 'utf-8').replace(/\s+/g, ' ');
        expect(fullText, skill + ' Section 11').toContain('significant UI scope and `/plan-design-review` is installed');
        expect(fullText, skill + ' Section 11').toContain('./setup --host codex --add-include plan-design-review');
      }
    }

    const cAdd = runCodex(['--add-include', 'plan-design-review', '--no-plan-tune-hooks']);
    expect(cAdd.status, cAdd.stdout + cAdd.stderr).toBe(0);
    expect(fs.existsSync(path.join(codexSkillsDir, 'gstack-plan-design-review', 'SKILL.md'))).toBe(true);

    const cReset = runCodex(['--pack', 'core', '--include', '', '--no-plan-tune-hooks']);
    expect(cReset.status, cReset.stdout + cReset.stderr).toBe(0);
    expect(fs.existsSync(path.join(codexSkillsDir, 'gstack-plan-design-review', 'SKILL.md'))).toBe(false);
  }, 120_000);

  test('Codex /setup-browser-cookies resolves readable browse/SKILL.md and BROWSER.md from an unrelated project for --add-include, --pack browser, and Windows copy roots', () => {
    const f = makeSetupFixture();
    fs.copyFileSync(path.join(ROOT, 'BROWSER.md'), path.join(f.installDir, 'BROWSER.md'));
    for (const skill of f.allSkills) {
      const tmplSrc = path.join(ROOT, skill, 'SKILL.md.tmpl');
      if (fs.existsSync(tmplSrc)) {
        const dst = path.join(f.installDir, skill, 'SKILL.md.tmpl');
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(tmplSrc, dst);
      }
      const secSrc = path.join(ROOT, skill, 'sections');
      if (fs.existsSync(secSrc)) {
        fs.cpSync(secSrc, path.join(f.installDir, skill, 'sections'), { recursive: true });
      }
    }

    const { envCodex, runCodex, codexSkillsDir } = makeCodexRunner(f);
    const codexRoot = path.join(codexSkillsDir, 'gstack');

    // Unrelated project directory (outside gstack checkout, no BROWSER.md or browse/SKILL.md).
    const unrelatedProject = mktemp('gstack-unrelated-project-');
    expect(fs.existsSync(path.join(unrelatedProject, 'BROWSER.md'))).toBe(false);
    expect(fs.existsSync(path.join(unrelatedProject, 'browse', 'SKILL.md'))).toBe(false);

    const resolveFromProject = (rootOverride?: string) =>
      spawnSync(
        'bash',
        [
          '-euo',
          'pipefail',
          '-c',
          [
            'if [ -r BROWSER.md ] && [ -r browse/SKILL.md ]; then',
            '  DOC_ROOT="$PWD"',
            'else',
            '  GSTACK_ROOT="${GSTACK_ROOT:-$HOME/.codex/skills/gstack}"',
            '  [ -r "$GSTACK_ROOT/bin/gstack-skill-start" ]',
            '  DOC_ROOT="$GSTACK_ROOT"',
            '  if [ ! -r "$DOC_ROOT/browse/SKILL.md" ] || [ ! -r "$DOC_ROOT/BROWSER.md" ]; then',
            '    DOC_ROOT="$(head -1 "$GSTACK_ROOT/.source-path" | tr -d "\\r")"',
            '  fi',
            'fi',
            '[ -r "$DOC_ROOT/browse/SKILL.md" ]',
            '[ -r "$DOC_ROOT/BROWSER.md" ]',
            'printf "%s\\n" "$DOC_ROOT"',
          ].join('\n'),
        ],
        {
          cwd: unrelatedProject,
          encoding: 'utf-8',
          env: rootOverride ? { ...envCodex, GSTACK_ROOT: rootOverride } : envCodex,
          timeout: 15_000,
        },
      );

    // 1. Standalone opt-in: Core + setup-browser-cookies (without registering gstack-browse).
    const cStandalone = runCodex(['--pack', 'core', '--include', '', '--no-plan-tune-hooks']);
    expect(cStandalone.status, cStandalone.stdout + cStandalone.stderr).toBe(0);
    const cAdd = runCodex(['--add-include', 'setup-browser-cookies', '--no-plan-tune-hooks']);
    expect(cAdd.status, cAdd.stdout + cAdd.stderr).toBe(0);

    const installedSkillPath = path.join(codexSkillsDir, 'gstack-setup-browser-cookies', 'SKILL.md');
    expect(fs.existsSync(installedSkillPath)).toBe(true);
    expect(fs.existsSync(path.join(codexSkillsDir, 'gstack-browse', 'SKILL.md'))).toBe(false);

    // Verify the rendered Codex skill itself instructs the root resolution, .source-path fallback,
    // readability verification, host-specific setup hint, and host $B preference.
    const installedSkill = fs.readFileSync(installedSkillPath, 'utf-8');
    expect(installedSkill).toContain('installed root containing `bin/gstack-skill-start` (`$GSTACK_ROOT`)');
    expect(installedSkill).toContain('read its `.source-path` file to resolve the source checkout root');
    expect(installedSkill).toContain('Verify both `browse/SKILL.md` and `BROWSER.md` are readable');
    expect(installedSkill).toContain('./setup --host codex');
    expect(installedSkill).toContain('`$GSTACK_ROOT/browse/dist/browse`');
    expect(installedSkill).not.toContain('~/.claude/skills/gstack');

    // POSIX runtime root exposes readable browse/SKILL.md (symlink, so Codex does not register /browse) and BROWSER.md.
    expect(fs.lstatSync(path.join(codexRoot, 'browse', 'SKILL.md')).isSymbolicLink()).toBe(true);
    const resolvedStandalone = resolveFromProject();
    expect(resolvedStandalone.status, resolvedStandalone.stderr).toBe(0);
    const standaloneDocRoot = resolvedStandalone.stdout.trim();
    expect(standaloneDocRoot).toBe(codexRoot);
    const browseDoc = fs.readFileSync(path.join(standaloneDocRoot, 'browse', 'SKILL.md'), 'utf-8');
    expect(browseDoc).toContain('## BROWSER SETUP');
    expect(browseDoc).toContain('## Browser fallback');
    expect(browseDoc).toContain('$GSTACK_ROOT/browse/dist/browse');
    expect(fs.readFileSync(path.join(standaloneDocRoot, 'BROWSER.md'), 'utf-8')).toContain('#### Choosing a source and checking sign-in');

    // 2. Full browser pack: both gstack-setup-browser-cookies and gstack-browse installed; runtime root keeps symlinked ref.
    const cBrowser = runCodex(['--pack', 'browser', '--include', '', '--no-plan-tune-hooks']);
    expect(cBrowser.status, cBrowser.stdout + cBrowser.stderr).toBe(0);
    expect(fs.existsSync(installedSkillPath)).toBe(true);
    expect(fs.existsSync(path.join(codexSkillsDir, 'gstack-browse', 'SKILL.md'))).toBe(true);
    expect(fs.lstatSync(path.join(codexRoot, 'browse', 'SKILL.md')).isSymbolicLink()).toBe(true);

    const resolvedBrowser = resolveFromProject();
    expect(resolvedBrowser.status, resolvedBrowser.stderr).toBe(0);
    expect(fs.readFileSync(path.join(resolvedBrowser.stdout.trim(), 'browse', 'SKILL.md'), 'utf-8')).toContain('## BROWSER SETUP');
    expect(fs.readFileSync(path.join(resolvedBrowser.stdout.trim(), 'BROWSER.md'), 'utf-8')).toContain('#### Choosing a source and checking sign-in');

    // 3. Windows Codex copy root (IS_WINDOWS=1): browse/SKILL.md must NOT be copied into the runtime root
    // (a real SKILL.md copy would leak /browse on Core and duplicate it on --pack browser), while BROWSER.md
    // and .source-path ARE written so the .source-path fallback resolves both readable files from unrelatedProject.
    const setupSrc = fs.readFileSync(path.join(ROOT, 'setup'), 'utf-8');
    const extractFn = (name: string) => {
      const start = setupSrc.indexOf('\n' + name + '() {');
      const end = setupSrc.indexOf('\n}\n', start);
      if (start < 0 || end < 0) throw new Error('Could not locate ' + name + ' in setup');
      return setupSrc.slice(start + 1, end + 2);
    };
    const winRoot = path.join(mktemp('gstack-win-codex-root-'), 'gstack');
    const winBuild = spawnSync(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        [
          'IS_WINDOWS=1',
          extractFn('_link_or_copy'),
          extractFn('_link_runtime_dists'),
          extractFn('_link_codex_skill_refs'),
          extractFn('_copy_skill_md'),
          extractFn('create_codex_runtime_root'),
          'create_codex_runtime_root "' + f.installDir + '" "' + winRoot + '"',
        ].join('\n'),
      ],
      { cwd: unrelatedProject, encoding: 'utf-8', env: envCodex, timeout: 60_000 },
    );
    expect(winBuild.status, winBuild.stderr).toBe(0);
    expect(fs.existsSync(path.join(winRoot, 'browse', 'SKILL.md'))).toBe(false);
    expect(fs.existsSync(path.join(winRoot, 'BROWSER.md'))).toBe(true);
    expect(fs.lstatSync(path.join(winRoot, 'BROWSER.md')).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(winRoot, '.source-path'))).toBe(true);

    const resolvedWin = resolveFromProject(winRoot);
    expect(resolvedWin.status, resolvedWin.stderr).toBe(0);
    expect(fs.realpathSync(resolvedWin.stdout.trim())).toBe(fs.realpathSync(f.installDir));
    expect(fs.readFileSync(path.join(resolvedWin.stdout.trim(), 'browse', 'SKILL.md'), 'utf-8')).toContain('## BROWSER SETUP');
    expect(fs.readFileSync(path.join(resolvedWin.stdout.trim(), 'BROWSER.md'), 'utf-8')).toContain('#### Choosing a source and checking sign-in');
  }, 120_000);

});
