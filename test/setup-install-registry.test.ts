/**
 * Install ownership rules (docs/ADDING_A_HOST.md "Install ownership rules"),
 * exercised through the real ./setup, gstack-relink, gstack-config and
 * gstack-uninstall against throwaway checkouts and HOMEs.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canRevokeWrites } from './helpers/fs-caps';
import { cleanupFixtures, cleanupSeed, makeFixture, makeSource, put, registryRows, ROOT, runSetup, setVersion, tree } from './helpers/install-fixture';

afterEach(cleanupFixtures);
afterAll(cleanupSeed);

const bash = (script: string, env: Record<string, string> = {}) =>
  spawnSync('bash', ['-c', script], { encoding: 'utf8', timeout: 30_000, env: { ...process.env, ...env } });

describe.skipIf(process.platform === 'win32')('setup entry path', () => {
  test('an unknown option is rejected before anything is written, with the corrected command', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.dir, 'gstack'));
    const before = tree(f.dir);
    const r = runSetup(f, join(src, 'setup'), ['--hots', 'codex']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('Unknown option: --hots — nothing was installed or changed.');
    expect(r.stderr).toContain('Did you mean: ./setup --host codex');
    expect(tree(f.dir)).toEqual(before);
  }, 30_000);
});

describe.skipIf(process.platform === 'win32')('install ownership rules', () => {
  test('--host codex leaves an existing Claude install untouched: hooks, render, links (#2347)', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.home, '.claude/skills/gstack'));
    expect(runSetup(f, join(src, 'setup'), ['--host', 'claude']).status).toBe(0);
    // The user removed the Stop hook; a stale gbrain render exists for Claude.
    expect(bash(`"${src}/bin/gstack-settings-hook" remove-source --source gstack-timeline-stop`, f.env).status).toBe(0);
    put(join(f.home, '.gstack/render/claude/review/SKILL.md'), 'claude render\n');
    // The checkout itself lives in ~/.claude/skills/gstack and is shared by
    // both hosts (Codex gets its .agents render there); everything else under
    // ~/.claude belongs to the Claude install.
    const claudeInstall = () => {
      const t = tree(join(f.home, '.claude')) as { skills: Record<string, unknown> };
      delete t.skills.gstack;
      return t;
    };
    const claudeBefore = claudeInstall();
    const renderBefore = tree(join(f.home, '.gstack/render'));

    const r = runSetup(f, join(src, 'setup'), ['--host', 'codex']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(claudeInstall()).toEqual(claudeBefore);
    expect(tree(join(f.home, '.gstack/render'))).toEqual(renderBefore);
    expect(r.stderr).toContain("this checkout lives in Claude Code's skills directory");
    expect(registryRows(f).map(row => row[0]).sort()).toEqual(['claude', 'codex']);
  }, 60_000);

  test('a second checkout never silently replaces the global Claude install; --global does', () => {
    const f = makeFixture();
    const a = makeSource(f, join(f.home, 'src-a/gstack'), '1.91.10.0');
    const b = makeSource(f, join(f.home, 'src-b/gstack'), '1.91.14.0');
    expect(runSetup(f, join(a, 'setup'), []).status).toBe(0);
    const link = join(f.home, '.claude/skills/gstack');
    expect(realpathSync(link)).toBe(realpathSync(a));
    const before = tree(join(f.home, '.claude'));

    const refused = runSetup(f, join(b, 'setup'), []);
    expect(refused.status, refused.stderr).toBe(0);
    expect(refused.stderr).toContain(`Left alone: ${link}, the global Claude install, which links to another gstack checkout:`);
    expect(refused.stderr).toContain('Rule: setup never silently replaces a global install from a different checkout.');
    expect(refused.stderr).toContain('./setup --global');
    expect(refused.stdout).toMatch(/claude\s+full\s+global\s+skipped/);
    expect(tree(join(f.home, '.claude'))).toEqual(before);

    const replaced = runSetup(f, join(b, 'setup'), ['--global']);
    expect(replaced.status, replaced.stderr).toBe(0);
    expect(realpathSync(link)).toBe(realpathSync(b));
    expect(registryRows(f).filter(r => r[0] === 'claude').map(r => r[5])).toEqual([realpathSync(b)]);
  }, 60_000);

  test('installs at different old versions each report their own old -> new row', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.home, '.claude/skills/gstack'), '1.91.12.0');
    for (const host of ['claude', 'codex']) expect(runSetup(f, join(src, 'setup'), ['--host', host]).status).toBe(0);
    const file = join(f.home, '.gstack/installs.tsv');
    put(file, readFileSync(file, 'utf8').replace(/^(claude\t(?:[^\t]*\t){5})1\.91\.12\.0/m, '$11.91.10.0'));
    setVersion(src, '1.91.14.0');
    const r = runSetup(f, join(src, 'setup'), ['--refresh-registered']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/claude\s+full\s+global\s+updated\s+1\.91\.10\.0 -> 1\.91\.14\.0/);
    expect(r.stdout).toMatch(/codex\s+full\s+global\s+updated\s+1\.91\.12\.0 -> 1\.91\.14\.0/);
    expect((lstatSync(file).mode & 0o777).toString(8)).toBe('600');
  }, 90_000);

  test('--refresh-registered refreshes multiple custom CODEX_HOME installs independently and leaves default ~/.codex and user files untouched', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.home, 'gstack'), '1.91.12.0');
    const codexA = join(f.home, 'codex-work');
    const codexB = join(f.home, 'codex-personal');
    const codexDefault = join(f.home, '.codex');
    const codexUnregistered = join(f.home, 'codex-other');

    put(join(codexA, 'config.toml'), 'model = "gpt-5.6-sol"\n');
    put(join(codexA, 'skills/my-work-skill/SKILL.md'), '---\nname: my-work-skill\ndescription: work\n---\n');
    put(join(codexB, 'config.toml'), 'model = "gpt-6.3-astra"\n');
    put(join(codexB, 'skills/my-personal-skill/SKILL.md'), '---\nname: my-personal-skill\ndescription: personal\n---\n');
    put(join(codexDefault, 'config.toml'), 'model = "gpt-6.3-astra"\n');
    put(join(codexDefault, 'skills/my-default-skill/SKILL.md'), '---\nname: my-default-skill\ndescription: default\n---\n');
    put(join(codexUnregistered, 'config.toml'), 'model = "gpt-6.3-astra"\n');
    put(join(codexUnregistered, 'skills/my-other-skill/SKILL.md'), '---\nname: my-other-skill\ndescription: other\n---\n');
    const defaultBefore = tree(codexDefault);
    const unregisteredBefore = tree(codexUnregistered);

    for (const codexHome of [codexA, codexB]) {
      const init = runSetup(f, join(src, 'setup'), ['--host', 'codex'], { env: { CODEX_HOME: codexHome } });
      expect(init.status, init.stdout + init.stderr).toBe(0);
    }
    expect(tree(codexDefault)).toEqual(defaultBefore);
    expect(registryRows(f).map(row => [row[0], row[3], row[6]]).sort()).toEqual([
      ['codex', join(codexB, 'skills'), '1.91.12.0'],
      ['codex', join(codexA, 'skills'), '1.91.12.0'],
    ]);

    const regFile = join(f.home, '.gstack/installs.tsv');
    put(
      regFile,
      readFileSync(regFile, 'utf8').replace(
        new RegExp(`^(codex\\tglobal\\t-\\t${join(codexA, 'skills').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\t[^\\t]*\\t[^\\t]*\\t)1\\.91\\.12\\.0`, 'm'),
        '$11.91.10.0',
      ),
      0o600,
    );

    setVersion(src, '1.91.14.0');
    const refreshNoEnv = runSetup(f, join(src, 'setup'), ['--refresh-registered']);
    expect(refreshNoEnv.status, refreshNoEnv.stdout + refreshNoEnv.stderr).toBe(0);
    expect(refreshNoEnv.stdout).toMatch(/codex\s+full\s+global\s+updated\s+1\.91\.10\.0 -> 1\.91\.14\.0\s+~\/codex-work\/skills/);
    expect(refreshNoEnv.stdout).toMatch(/codex\s+full\s+global\s+updated\s+1\.91\.12\.0 -> 1\.91\.14\.0\s+~\/codex-personal\/skills/);
    expect(refreshNoEnv.stdout).toContain('model profile: gpt-5.6-sol');
    expect(refreshNoEnv.stdout).toContain('model profile: gpt-6-astra');
    expect(tree(codexDefault)).toEqual(defaultBefore);
    expect(tree(codexUnregistered)).toEqual(unregisteredBefore);

    const rowsAfterFirst = registryRows(f).sort((a, b) => a[3].localeCompare(b[3]));
    expect(rowsAfterFirst.map(row => [row[0], row[1], row[3], row[4], row[6]])).toEqual([
      ['codex', 'global', join(codexB, 'skills'), join(codexB, 'skills/gstack'), '1.91.14.0'],
      ['codex', 'global', join(codexA, 'skills'), join(codexA, 'skills/gstack'), '1.91.14.0'],
    ]);
    expect(rowsAfterFirst[0][8]).not.toBe('committed');
    expect(rowsAfterFirst[1][8]).not.toBe('committed');
    expect(rowsAfterFirst[0][8]).not.toBe(rowsAfterFirst[1][8]);
    expect(readFileSync(join(codexA, 'skills/gstack-review/SKILL.md'), 'utf8')).toContain(`"${join(codexA, 'skills/gstack/bin/gstack-skill-start')}" --skill "review" --model "gpt-5.6-sol"`);
    expect(readFileSync(join(codexB, 'skills/gstack-review/SKILL.md'), 'utf8')).toContain(`"${join(codexB, 'skills/gstack/bin/gstack-skill-start')}" --skill "review" --model "gpt-6-astra"`);
    expect(readFileSync(join(codexA, 'skills/gstack-review/sections/full-workflow.md'), 'utf8')).toContain(`GSTACK_ROOT="${join(codexA, 'skills/gstack')}"`);
    expect(readFileSync(join(codexB, 'skills/gstack-review/sections/full-workflow.md'), 'utf8')).toContain(`GSTACK_ROOT="${join(codexB, 'skills/gstack')}"`);
    expect(readFileSync(join(codexA, 'skills/my-work-skill/SKILL.md'), 'utf8')).toContain('name: my-work-skill');
    expect(readFileSync(join(codexB, 'skills/my-personal-skill/SKILL.md'), 'utf8')).toContain('name: my-personal-skill');
    expect(readFileSync(join(codexA, 'config.toml'), 'utf8')).toBe('model = "gpt-5.6-sol"\n');
    expect(readFileSync(join(codexB, 'config.toml'), 'utf8')).toBe('model = "gpt-6.3-astra"\n');

    // Inheriting CODEX_HOME pointing at one registered home (or an unregistered home)
    // must still refresh each registered home at its own saved destination.
    setVersion(src, '1.91.15.0');
    const refreshWithOneEnv = runSetup(f, join(src, 'setup'), ['--refresh-registered'], { env: { CODEX_HOME: codexA } });
    expect(refreshWithOneEnv.status, refreshWithOneEnv.stdout + refreshWithOneEnv.stderr).toBe(0);
    expect(refreshWithOneEnv.stdout).toMatch(/codex\s+full\s+global\s+updated\s+1\.91\.14\.0 -> 1\.91\.15\.0\s+~\/codex-work\/skills/);
    expect(refreshWithOneEnv.stdout).toMatch(/codex\s+full\s+global\s+updated\s+1\.91\.14\.0 -> 1\.91\.15\.0\s+~\/codex-personal\/skills/);
    expect(tree(codexDefault)).toEqual(defaultBefore);
    expect(tree(codexUnregistered)).toEqual(unregisteredBefore);
    expect(registryRows(f).map(row => [row[0], row[3], row[6]]).sort()).toEqual([
      ['codex', join(codexB, 'skills'), '1.91.15.0'],
      ['codex', join(codexA, 'skills'), '1.91.15.0'],
    ]);

    setVersion(src, '1.91.16.0');
    const refreshWithUnregisteredEnv = runSetup(f, join(src, 'setup'), ['--refresh-registered'], { env: { CODEX_HOME: codexUnregistered } });
    expect(refreshWithUnregisteredEnv.status, refreshWithUnregisteredEnv.stdout + refreshWithUnregisteredEnv.stderr).toBe(0);
    expect(tree(codexDefault)).toEqual(defaultBefore);
    expect(tree(codexUnregistered)).toEqual(unregisteredBefore);
    expect(registryRows(f).map(row => [row[0], row[3], row[6]]).sort()).toEqual([
      ['codex', join(codexB, 'skills'), '1.91.16.0'],
      ['codex', join(codexA, 'skills'), '1.91.16.0'],
    ]);

    const status = runSetup(f, join(src, 'setup'), ['--status']);
    expect(status.status, status.stdout + status.stderr).toBe(0);
    expect(status.stdout).toMatch(/codex\s+full\s+global\s+current\s+1\.91\.16\.0\s+~\/codex-work\/skills/);
    expect(status.stdout).toMatch(/codex\s+full\s+global\s+current\s+1\.91\.16\.0\s+~\/codex-personal\/skills/);
  }, 180_000);

  test('--refresh-registered refreshes both default ~/.codex and a custom CODEX_HOME without clobbering the default model profile', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.home, 'gstack'), '1.91.12.0');
    const codexCustom = join(f.home, 'codex-custom');
    put(join(f.home, '.codex/config.toml'), 'model = "gpt-6.3-astra"\n');
    put(join(codexCustom, 'config.toml'), 'model = "gpt-5.6-sol"\n');

    expect(runSetup(f, join(src, 'setup'), ['--host', 'codex']).status).toBe(0);
    expect(runSetup(f, join(src, 'setup'), ['--host', 'codex'], { env: { CODEX_HOME: codexCustom } }).status).toBe(0);

    setVersion(src, '1.91.14.0');
    const refresh = runSetup(f, join(src, 'setup'), ['--refresh-registered'], { env: { CODEX_HOME: codexCustom } });
    expect(refresh.status, refresh.stdout + refresh.stderr).toBe(0);
    expect(refresh.stdout).toMatch(/codex\s+full\s+global\s+updated\s+1\.91\.12\.0 -> 1\.91\.14\.0\s+~\/\.codex\/skills/);
    expect(refresh.stdout).toMatch(/codex\s+full\s+global\s+updated\s+1\.91\.12\.0 -> 1\.91\.14\.0\s+~\/codex-custom\/skills/);

    const rows = registryRows(f).sort((a, b) => a[3].localeCompare(b[3]));
    expect(rows.map(row => [row[0], row[3], row[6]])).toEqual([
      ['codex', join(f.home, '.codex/skills'), '1.91.14.0'],
      ['codex', join(codexCustom, 'skills'), '1.91.14.0'],
    ]);
    expect(rows[0][8]).toBe('committed');
    expect(rows[1][8]).not.toBe('committed');
    // Refreshing codex-custom last must not rewrite shared .agents/skills to gpt-5.6-sol.
    expect(readFileSync(join(f.home, '.codex/skills/gstack-review/SKILL.md'), 'utf8')).toContain('--skill "review" --model "gpt-6-astra"');
    expect(readFileSync(join(codexCustom, 'skills/gstack-review/SKILL.md'), 'utf8')).toContain('--skill "review" --model "gpt-5.6-sol"');
  }, 120_000);

  test('--refresh-registered failure reports the registered CODEX_HOME destination and retry command', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.home, 'gstack'), '1.91.12.0');
    const codexCustom = join(f.home, 'codex-work');
    expect(runSetup(f, join(src, 'setup'), ['--host', 'codex'], { env: { CODEX_HOME: codexCustom } }).status).toBe(0);

    // Mid-install failure (child writes its own summary row via _setup_exit_summary)
    if (canRevokeWrites()) {
      chmodSync(join(codexCustom, 'skills'), 0o555);
      let midFail;
      try {
        midFail = runSetup(f, join(src, 'setup'), ['--refresh-registered']);
      } finally {
        chmodSync(join(codexCustom, 'skills'), 0o755);
      }
      expect(midFail.status).toBe(1);
      expect(midFail.stdout).toMatch(/codex\s+full\s+global\s+failed.*~\/codex-work\/skills/);
      expect(midFail.stdout).toContain(`Retry: cd ${realpathSync(src)} && CODEX_HOME=${codexCustom} ./setup --host codex --global`);
    }

    // Pre-install failure (parent synthesizes the failed summary row; independent of chmod write enforcement)
    chmodSync(join(src, 'browse/dist/browse'), 0o644);
    let preFail;
    try {
      preFail = runSetup(f, join(src, 'setup'), ['--refresh-registered']);
    } finally {
      chmodSync(join(src, 'browse/dist/browse'), 0o755);
    }
    expect(preFail.status).toBe(1);
    expect(preFail.stdout).toMatch(/codex\s+full\s+global\s+failed.*~\/codex-work\/skills/);
    expect(preFail.stdout).toContain(`Retry: cd ${realpathSync(src)} && CODEX_HOME=${codexCustom} ./setup --host codex --global`);
  }, 120_000);

  test('custom CODEX_HOME refuses silent wrong-model activation when per-install render fails and escapes retry paths', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.home, 'gstack dir'), '1.91.12.0');
    const stateDir = join(f.home, 'state dir');
    const codexSpace = join(f.home, 'codex $work');
    put(join(f.home, '.codex/config.toml'), 'model = "gpt-6.3-astra"\n');
    put(join(codexSpace, 'config.toml'), 'model = "gpt-5.6-sol"\n');

    const r = runSetup(f, join(src, 'setup'), ['--host', 'codex'], {
      env: { CODEX_HOME: codexSpace, GSTACK_HOME: stateDir },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('cannot activate custom CODEX_HOME');
    expect(r.stderr).toContain('gpt-5.6-sol');
    expect(r.stderr).toMatch(/codex\s+full\s+global\s+failed/);
    expect(r.stderr).toContain('codex\\ \\$work');
    expect(r.stderr).toContain('gstack\\ dir');
    expect(existsSync(join(codexSpace, 'skills/gstack-review'))).toBe(false);
    expect(registryRows(f, stateDir)).toEqual([]);
  }, 120_000);

  test('an uninstalled host is dropped from the registry and an upgrade does not resurrect it', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.home, 'gstack'));
    for (const host of ['claude', 'codex']) expect(runSetup(f, join(src, 'setup'), ['--host', host]).status).toBe(0);
    const un = spawnSync('bash', [join(src, 'bin/gstack-uninstall'), '--force', '--keep-state'], { cwd: f.home, env: f.env, encoding: 'utf8', timeout: 30_000 });
    expect(un.status, un.stderr).toBe(0);
    expect(registryRows(f)).toEqual([]);
    const r = runSetup(f, join(src, 'setup'), ['--refresh-registered']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(existsSync(join(f.home, '.codex/skills')) ? readdirSync(join(f.home, '.codex/skills')).filter(n => n.startsWith('gstack')) : []).toEqual([]);
  }, 90_000);

  test('a failed migration is a failed row, keeps its marker, and is retried (non-default state root)', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.dir, 'gstack'), '1.91.14.0');
    const state = join(f.dir, 'state');
    const env = { GSTACK_HOME: state };
    put(join(state, '.last-setup-version'), '1.91.13.0\n');
    put(join(state, 'config.yaml'), 'telemetry: off\n');
    put(join(src, 'gstack-upgrade/migrations/v1.91.13.2.sh'), `#!/bin/sh\necho ok >> "${f.dir}/ran-13.2"\n`, 0o755);
    put(join(src, 'gstack-upgrade/migrations/v1.91.13.5.sh'), `#!/bin/sh\necho try >> "${f.dir}/ran-13.5"\nexit 3\n`, 0o755);

    const first = runSetup(f, join(src, 'setup'), ['--host', 'codex'], { env });
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(first.stderr).toContain('migration 1.91.13.5 failed');
    expect(first.stdout).toMatch(/state\s+unknown\s+global\s+failed\s+1\.91\.13\.2 -> 1\.91\.14\.0/);
    expect(readFileSync(join(state, '.last-setup-version'), 'utf8').trim()).toBe('1.91.13.2');
    expect(existsSync(join(f.home, '.gstack/.last-setup-version'))).toBe(false);
    expect(registryRows(f, state).map(r => r[0])).toEqual(['codex']);

    put(join(src, 'gstack-upgrade/migrations/v1.91.13.5.sh'), `#!/bin/sh\necho try >> "${f.dir}/ran-13.5"\n`, 0o755);
    const retry = runSetup(f, join(src, 'setup'), ['--host', 'codex'], { env });
    expect(retry.status).toBe(0);
    expect(readFileSync(join(f.dir, 'ran-13.2'), 'utf8')).toBe('ok\n');
    expect(readFileSync(join(f.dir, 'ran-13.5'), 'utf8')).toBe('try\ntry\n');
    expect(readFileSync(join(state, '.last-setup-version'), 'utf8').trim()).toBe('1.91.14.0');
  }, 90_000);

  test('relink from a vendored project copy touches only that copy, and its failures are reported', () => {
    const f = makeFixture();
    const global = makeSource(f, join(f.home, 'gstack'));
    expect(runSetup(f, join(global, 'setup'), ['--no-prefix']).status).toBe(0);
    const project = join(f.dir, 'proj');
    mkdirSync(join(project, '.git'), { recursive: true });
    const vendored = makeSource(f, join(project, '.claude/skills/gstack'));
    expect(runSetup(f, join(vendored, 'setup'), ['--no-prefix'], { cwd: project }).status).toBe(0);
    const globalBefore = tree(join(f.home, '.claude'));

    put(join(f.home, '.gstack/config.yaml'), 'telemetry: off\nskill_prefix: true\n');
    const r = spawnSync('bash', [join(vendored, 'bin/gstack-relink')], { cwd: project, env: f.env, encoding: 'utf8', timeout: 30_000 });
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(join(project, '.claude/skills/gstack-review/SKILL.md'))).toBe(true);
    expect(tree(join(f.home, '.claude'))).toEqual(globalBefore);

    const loose = makeSource(f, join(f.dir, 'loose/gstack'));
    const set = spawnSync('bash', [join(loose, 'bin/gstack-config'), 'set', 'skill_prefix', 'false'], { cwd: f.dir, env: f.env, encoding: 'utf8', timeout: 30_000 });
    expect(set.stderr).toContain('relinking the installed skills failed');
  }, 90_000);

  test('--refresh-registered from inside the checkout ignores its own .agents render and does not reinstall Codex (#4835)', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.home, '.claude/skills/gstack'));
    expect(spawnSync('git', ['init', '-q', src], { env: f.env, encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
    for (const host of ['claude', 'codex']) expect(runSetup(f, join(src, 'setup'), ['--host', host]).status).toBe(0);
    expect(existsSync(join(src, '.agents/skills/gstack/SKILL.md'))).toBe(true);
    const file = join(f.home, '.gstack/installs.tsv');
    put(file, readFileSync(file, 'utf8').split('\n').filter(l => !l.startsWith('codex\t')).join('\n'), 0o600);
    rmSync(join(f.home, '.codex/skills'), { recursive: true, force: true });
    const r = runSetup(f, join(src, 'setup'), ['--refresh-registered'], { cwd: src });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(existsSync(join(f.home, '.codex/skills')) ? readdirSync(join(f.home, '.codex/skills')).filter(n => n.startsWith('gstack')) : []).toEqual([]);
    expect(registryRows(f).map(row => row[0])).toEqual(['claude']);
    expect(r.stdout).not.toMatch(/^\s*codex\s/m);
  }, 120_000);

  test('--refresh-registered still discovers a project that vendored gstack at .agents/skills/gstack', () => {
    const f = makeFixture();
    const project = join(f.dir, 'proj');
    mkdirSync(project, { recursive: true });
    expect(spawnSync('git', ['init', '-q', project], { env: f.env, encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
    const vendored = makeSource(f, join(project, '.agents/skills/gstack'));
    const r = runSetup(f, join(vendored, 'setup'), ['--refresh-registered'], { cwd: project });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(registryRows(f).filter(row => row[0] === 'codex').map(row => [row[1], row[5]])).toEqual([['project', realpathSync(vendored)]]);
  }, 120_000);
});

describe.skipIf(process.platform === 'win32')('disabled_skills (#1206)', () => {
  test('set relinks Claude now, other hosts on refresh, keeps runtime files, and "" re-enables', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.home, '.claude/skills/gstack'));
    for (const host of ['claude', 'codex']) expect(runSetup(f, join(src, 'setup'), ['--host', host, '--no-prefix', '--pack', 'full']).status).toBe(0);
    const config = (...args: string[]) => spawnSync('bash', [join(src, 'bin/gstack-config'), 'set', 'disabled_skills', ...args], { cwd: f.home, env: f.env, encoding: 'utf8', timeout: 30_000 });

    const typo = config('make-pdff');
    expect(typo.status).toBe(1);
    expect(typo.stderr).toContain("Did you mean 'make-pdf'?");
    expect(config('gstack-upgrade').status).toBe(1);

    const set = config('make-pdf, gstack-pair-agent');
    expect(set.status, set.stderr).toBe(0);
    expect(set.stdout).toContain('Disabled (gstack-config disabled_skills, not registered): make-pdf pair-agent');
    expect(set.stdout).toContain(`apply to codex (${join(f.home, '.codex/skills')}): cd ${realpathSync(src)} && ./setup --host codex`);
    expect(existsSync(join(f.home, '.claude/skills/make-pdf'))).toBe(false);
    expect(existsSync(join(f.home, '.claude/skills/pair-agent'))).toBe(false);
    expect(existsSync(join(f.home, '.claude/skills/review/SKILL.md'))).toBe(true);
    expect(existsSync(join(src, 'make-pdf/SKILL.md'))).toBe(true);

    const refresh = runSetup(f, join(src, 'setup'), ['--refresh-registered']);
    expect(refresh.status, refresh.stdout + refresh.stderr).toBe(0);
    expect(existsSync(join(f.home, '.codex/skills/gstack-make-pdf'))).toBe(false);
    expect(existsSync(join(f.home, '.codex/skills/gstack-review/SKILL.md'))).toBe(true);
    expect(existsSync(join(f.home, '.claude/skills/make-pdf'))).toBe(false);
    expect(refresh.stdout).toContain('disabled skills (not registered on any host): make-pdf pair-agent');

    expect(config('').status).toBe(0);
    expect(existsSync(join(f.home, '.claude/skills/make-pdf/SKILL.md'))).toBe(true);
  }, 120_000);
});

describe.skipIf(process.platform === 'win32')('Antigravity CLI shares ~/.gemini with Gemini CLI', () => {
  const geminiCliFiles = (home: string) => ({
    settings: readFileSync(join(home, '.gemini/settings.json'), 'utf8'),
    skill: readFileSync(join(home, '.gemini/skills/my-skill/SKILL.md'), 'utf8'),
  });

  // A machine with gemini or agy installed must not change what auto selects.
  const pinnedPath = (f: { commands: string }) => ({
    PATH: [f.commands, ...(process.env.PATH ?? '').split(':').filter(d => d && !['gemini', 'agy'].some(bin => existsSync(join(d, bin))))].join(':'),
  });

  test('auto-detect ignores a Gemini-CLI-only ~/.gemini and selects agy by its own config dir', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.home, 'gstack'));
    put(join(f.home, '.gemini/settings.json'), '{"theme":"mine"}\n');
    put(join(f.home, '.gemini/skills/my-skill/SKILL.md'), '---\nname: my-skill\ndescription: mine\n---\n');
    const before = geminiCliFiles(f.home);

    const geminiOnly = runSetup(f, join(src, 'setup'), ['--host', 'auto'], { env: pinnedPath(f) });
    expect(geminiOnly.status, geminiOnly.stdout + geminiOnly.stderr).toBe(0);
    expect(existsSync(join(f.home, '.gemini/antigravity-cli'))).toBe(false);
    expect(registryRows(f).map(row => row[0])).not.toContain('agy');

    mkdirSync(join(f.home, '.gemini/antigravity-cli'), { recursive: true });
    const withAgy = runSetup(f, join(src, 'setup'), ['--host', 'auto'], { env: pinnedPath(f) });
    expect(withAgy.status, withAgy.stdout + withAgy.stderr).toBe(0);
    expect(existsSync(join(f.home, '.gemini/antigravity-cli/skills/gstack-review/SKILL.md'))).toBe(true);
    expect(registryRows(f).map(row => row[0])).toContain('agy');
    expect(geminiCliFiles(f.home)).toEqual(before);
    expect(readdirSync(join(f.home, '.gemini/skills'))).toEqual(['my-skill']);
  }, 120_000);

  test('--host antigravity (alias) installs under antigravity-cli/skills only; uninstall removes only gstack entries', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.home, 'gstack'));
    put(join(f.home, '.gemini/settings.json'), '{"theme":"mine"}\n');
    put(join(f.home, '.gemini/skills/my-skill/SKILL.md'), '---\nname: my-skill\ndescription: mine\n---\n');
    put(join(f.home, '.gemini/antigravity-cli/settings.json'), '{"agentMode":"plan"}\n');
    put(join(f.home, '.gemini/antigravity-cli/skills/gstack-notes/SKILL.md'), '---\nname: gstack-notes\ndescription: my notes\n---\n');
    const before = geminiCliFiles(f.home);

    const r = runSetup(f, join(src, 'setup'), ['--host', 'antigravity']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(registryRows(f).map(row => [row[0], row[3]])).toEqual([['agy', join(f.home, '.gemini/antigravity-cli/skills')]]);
    expect(readFileSync(join(f.home, '.gemini/antigravity-cli/skills/gstack/.source-path'), 'utf8').trim()).toBe(src);
    expect(readFileSync(join(src, '.gstack-installed-hosts'), 'utf8').split('\n')).toContain('agy');
    expect(existsSync(join(src, '.agy/skills/gstack-review/SKILL.md'))).toBe(true);
    expect(geminiCliFiles(f.home)).toEqual(before);

    const un = spawnSync('bash', [join(src, 'bin/gstack-uninstall'), '--force', '--keep-state'], { cwd: f.home, env: f.env, encoding: 'utf8', timeout: 30_000 });
    expect(un.status, un.stderr).toBe(0);
    expect(readdirSync(join(f.home, '.gemini/antigravity-cli/skills'))).toEqual(['gstack-notes']);
    expect(readFileSync(join(f.home, '.gemini/antigravity-cli/settings.json'), 'utf8')).toBe('{"agentMode":"plan"}\n');
    expect(geminiCliFiles(f.home)).toEqual(before);
    expect(registryRows(f)).toEqual([]);
  }, 120_000);

  test('auto selects Gemini CLI only for gemini on PATH, never for a bare ~/.gemini', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.home, 'gstack'));
    put(join(f.home, '.gemini/settings.json'), '{"theme":"mine"}\n');
    put(join(f.home, '.gemini/skills/my-skill/SKILL.md'), '---\nname: my-skill\ndescription: mine\n---\n');
    const before = geminiCliFiles(f.home);

    const bare = runSetup(f, join(src, 'setup'), ['--host', 'auto'], { env: pinnedPath(f) });
    expect(bare.status, bare.stdout + bare.stderr).toBe(0);
    expect(registryRows(f).map(row => row[0])).not.toContain('gemini');
    expect(readdirSync(join(f.home, '.gemini/skills'))).toEqual(['my-skill']);

    put(join(f.commands, 'gemini'), '#!/bin/sh\nexit 0\n', 0o755);
    const onPath = runSetup(f, join(src, 'setup'), ['--host', 'auto'], { env: pinnedPath(f) });
    expect(onPath.status, onPath.stdout + onPath.stderr).toBe(0);
    expect(registryRows(f).filter(row => row[0] === 'gemini').map(row => row[3])).toEqual([join(f.home, '.gemini/skills')]);
    expect(existsSync(join(f.home, '.gemini/skills/gstack-review/SKILL.md'))).toBe(true);
    expect(existsSync(join(f.home, '.gemini/antigravity-cli'))).toBe(false);
    expect(geminiCliFiles(f.home)).toEqual(before);
  }, 120_000);

  test('--host gemini-cli (alias) writes only gstack entries in ~/.gemini/skills; uninstall removes only those', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.home, 'gstack'));
    put(join(f.home, '.gemini/settings.json'), '{"theme":"mine"}\n');
    put(join(f.home, '.gemini/skills/my-skill/SKILL.md'), '---\nname: my-skill\ndescription: mine\n---\n');
    put(join(f.home, '.gemini/skills/gstack-notes/SKILL.md'), '---\nname: gstack-notes\ndescription: my notes\n---\n');
    put(join(f.home, '.gemini/antigravity-cli/settings.json'), '{"agentMode":"plan"}\n');
    const before = { ...geminiCliFiles(f.home), notes: readFileSync(join(f.home, '.gemini/skills/gstack-notes/SKILL.md'), 'utf8') };
    const agyBefore = tree(join(f.home, '.gemini/antigravity-cli'));

    const r = runSetup(f, join(src, 'setup'), ['--host', 'gemini-cli']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('gstack ready (gemini)');
    expect(registryRows(f).map(row => [row[0], row[3]])).toEqual([['gemini', join(f.home, '.gemini/skills')]]);
    expect(readFileSync(join(f.home, '.gemini/skills/gstack/.source-path'), 'utf8').trim()).toBe(src);
    expect(readFileSync(join(src, '.gstack-installed-hosts'), 'utf8').split('\n')).toContain('gemini');
    expect(existsSync(join(src, '.gemini-cli/skills/gstack-review/SKILL.md'))).toBe(true);
    const entries = readdirSync(join(f.home, '.gemini/skills'));
    expect(entries.filter(n => !n.startsWith('gstack'))).toEqual(['my-skill']);
    expect(entries).toContain('gstack-review');
    expect({ ...geminiCliFiles(f.home), notes: readFileSync(join(f.home, '.gemini/skills/gstack-notes/SKILL.md'), 'utf8') }).toEqual(before);
    expect(tree(join(f.home, '.gemini/antigravity-cli'))).toEqual(agyBefore);

    const un = spawnSync('bash', [join(src, 'bin/gstack-uninstall'), '--force', '--keep-state'], { cwd: f.home, env: f.env, encoding: 'utf8', timeout: 30_000 });
    expect(un.status, un.stderr).toBe(0);
    expect(readdirSync(join(f.home, '.gemini/skills')).sort()).toEqual(['gstack-notes', 'my-skill']);
    expect({ ...geminiCliFiles(f.home), notes: readFileSync(join(f.home, '.gemini/skills/gstack-notes/SKILL.md'), 'utf8') }).toEqual(before);
    expect(tree(join(f.home, '.gemini/antigravity-cli'))).toEqual(agyBefore);
    expect(registryRows(f)).toEqual([]);
  }, 120_000);

  test('--local --host gemini is refused with the trusted-folder note and writes no skills', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.home, 'gstack'));
    const r = runSetup(f, join(src, 'setup'), ['--local', '--host', 'gemini']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Error: --local is only supported for Claude Code (not gemini).');
    expect(r.stderr).toContain('Gemini CLI loads workspace skills (.gemini/skills) only in trusted folders (/trust)');
    expect(existsSync(join(f.home, '.gemini'))).toBe(false);
    expect(existsSync(join(f.home, '.claude/skills'))).toBe(false);
    expect(r.stdout).not.toContain('gstack ready');
  }, 60_000);

  test('gemini and agy installed together: each arm writes only its own directory', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.home, 'gstack'));
    expect(runSetup(f, join(src, 'setup'), ['--host', 'gemini']).status).toBe(0);
    const geminiTree = tree(join(f.home, '.gemini/skills'));
    const agy = runSetup(f, join(src, 'setup'), ['--host', 'agy']);
    expect(agy.status, agy.stdout + agy.stderr).toBe(0);
    expect(tree(join(f.home, '.gemini/skills'))).toEqual(geminiTree);
    const agyTree = tree(join(f.home, '.gemini/antigravity-cli'));
    const again = runSetup(f, join(src, 'setup'), ['--host', 'gemini']);
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(tree(join(f.home, '.gemini/antigravity-cli'))).toEqual(agyTree);
    expect(registryRows(f).map(row => [row[0], row[3]]).sort()).toEqual([
      ['agy', join(f.home, '.gemini/antigravity-cli/skills')], ['gemini', join(f.home, '.gemini/skills')]]);
    expect(readFileSync(join(f.home, '.gemini/skills/gstack-review/SKILL.md'), 'utf8')).toContain('**Gemini CLI tool names:**');
    expect(readFileSync(join(f.home, '.gemini/antigravity-cli/skills/gstack-review/SKILL.md'), 'utf8')).toContain('**Antigravity tool names:**');
  }, 180_000);
});

describe('install registry helper', () => {
  const helper = join(ROOT, 'bin/gstack-install-registry.sh');

  test('parallel writers never lose a row; the file stays 0600', () => {
    const f = makeFixture();
    const state = join(f.dir, 'state');
    const script = `. "${helper}"; GSTACK_STATE_ROOT="${state}"
for i in $(seq 1 12); do gstack_install_registry_upsert host$i global - "/d/$i" "/r/$i" /src 1.0 - committed & done; wait
gstack_install_registry_rows | wc -l`;
    const r = bash(script);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe('12');
    expect((lstatSync(join(state, 'installs.tsv')).mode & 0o777).toString(8)).toBe('600');
    expect(existsSync(join(state, 'installs.tsv.lock'))).toBe(false);
  }, 30_000);

  test.skipIf(process.platform === 'win32')('known roots skip the checkout\'s own .agents render, through a symlinked path too, but keep a vendored copy (#4835)', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.dir, 'gstack'));
    expect(spawnSync('git', ['init', '-q', src], { encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
    mkdirSync(join(src, '.agents/skills/gstack'), { recursive: true });
    symlinkSync(join(src, 'bin'), join(src, '.agents/skills/gstack/bin'));
    symlinkSync(src, join(f.dir, 'via-link'));
    const project = join(f.dir, 'proj');
    mkdirSync(project, { recursive: true });
    expect(spawnSync('git', ['init', '-q', project], { encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
    makeSource(f, join(project, '.agents/skills/gstack'));
    const roots = (cwd: string) => spawnSync('bash', ['-c', `. "${helper}"; gstack_install_known_roots`], { cwd, env: { ...process.env, HOME: f.home }, encoding: 'utf8', timeout: 30_000 });
    for (const cwd of [src, join(f.dir, 'via-link'), join(src, 'bin')]) {
      const r = roots(cwd);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).not.toContain('/.agents/skills/gstack');
      expect(r.stdout).toContain('claude\tproject\t');
    }
    const r = roots(project);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`codex\tproject\t${project}/.agents/skills\t${project}/.agents/skills/gstack\n`);
  });

  test('a path with a tab is refused instead of corrupting the table', () => {
    const f = makeFixture();
    const r = bash(`. "${helper}"; GSTACK_STATE_ROOT="${join(f.dir, 'state')}"; gstack_install_registry_upsert claude global - "/a\tb" /r /s 1 - committed`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('contains a tab or newline');
  });

  test('gstack_install_setup_command formats vendored, project-local, custom, trailing-slash, and non-skills rows cleanly', () => {
    const f = makeFixture();
    const home = f.home;
    const projSrc = join(f.dir, 'my proj/.claude/skills/gstack');
    const globalSrc = join(home, '.claude/skills/gstack');
    const customProfile = join(f.dir, 'custom $profile');
    const runFmt = (args: string[], codexHome?: string) => {
      const env: Record<string, string> = { HOME: home };
      if (codexHome !== undefined) env.CODEX_HOME = codexHome;
      const quoted = args.map(a => `'${a.replace(/'/g, "'\\''")}'`).join(' ');
      const script = `${codexHome === undefined ? 'unset CODEX_HOME; ' : ''}. "${helper}"; gstack_install_setup_command ${quoted}`;
      const r = bash(script, env);
      expect(r.status, r.stderr).toBe(0);
      return r.stdout;
    };

    // Global Codex install served from a project-vendored checkout keeps --global.
    expect(runFmt([projSrc, 'codex', 'global', join(home, '.codex/skills')])).toBe(
      `cd ${f.dir}/my\\ proj/.claude/skills/gstack && ./setup --host codex --global`,
    );
    // Project-local Codex install preserves project scope (no --global, no CODEX_HOME).
    expect(runFmt([projSrc, 'codex', 'project', join(f.dir, 'my proj/.agents/skills')], customProfile)).toBe(
      `cd ${f.dir}/my\\ proj/.claude/skills/gstack && ./setup --host codex`,
    );
    // Trailing slash on custom Codex destination normalizes cleanly.
    expect(runFmt([globalSrc, 'codex', 'global', `${customProfile}/skills/`])).toBe(
      `cd ${globalSrc} && CODEX_HOME=${f.dir}/custom\\ \\$profile ./setup --host codex --global`,
    );
    // Default ~/.codex/skills stays concise when ambient CODEX_HOME is unset, and pins CODEX_HOME when it differs.
    expect(runFmt([globalSrc, 'codex', 'global', join(home, '.codex/skills')])).toBe(
      `cd ${globalSrc} && ./setup --host codex`,
    );
    expect(runFmt([globalSrc, 'codex', 'global', join(home, '.codex/skills')], customProfile)).toBe(
      `cd ${globalSrc} && CODEX_HOME=${join(home, '.codex')} ./setup --host codex --global`,
    );
    // Non-skills destination never invents a bogus CODEX_HOME.
    expect(runFmt([globalSrc, 'codex', 'global', join(f.dir, 'weird/custom')])).toBe(
      `cd ${globalSrc} && ./setup --host codex`,
    );
    // Non-Codex host quotes source path cleanly.
    expect(runFmt([projSrc, 'factory', 'global', join(home, '.factory/skills')])).toBe(
      `cd ${f.dir}/my\\ proj/.claude/skills/gstack && ./setup --host factory`,
    );
  });
});

describe.skipIf(process.platform === 'win32')('multi-profile Codex uninstall safety and gstack-config apply hints', () => {
  const countBrokenSymlinks = (dir: string): number => {
    let broken = 0;
    const walk = (cur: string) => {
      for (const entry of readdirSync(cur)) {
        const full = join(cur, entry);
        const st = lstatSync(full);
        if (st.isSymbolicLink()) {
          if (!existsSync(full)) broken += 1;
        } else if (st.isDirectory()) {
          walk(full);
        }
      }
    };
    if (existsSync(dir)) walk(dir);
    return broken;
  };

  const makeCleanPushedGitCheckout = (src: string, f: { dir: string; env: Record<string, string> }) => {
    const origin = join(f.dir, 'origin.git');
    const gitEnv = {
      ...f.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_CONFIG_NOSYSTEM: '1',
    };
    expect(spawnSync('git', ['init', '-q', '--bare', origin], { env: gitEnv, encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
    expect(spawnSync('git', ['init', '-q', '-b', 'main', src], { env: gitEnv, encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
    expect(spawnSync('git', ['-C', src, 'add', '.'], { env: gitEnv, encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
    expect(spawnSync('git', ['-C', src, 'commit', '-q', '-m', 'seed'], { env: gitEnv, encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
    expect(spawnSync('git', ['-C', src, 'remote', 'add', 'origin', origin], { env: gitEnv, encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
    expect(spawnSync('git', ['-C', src, 'push', '-q', '-u', 'origin', 'main'], { env: gitEnv, encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
  };

  test('shared checkout under ~/.claude/skills/gstack refuses uninstall when a custom Codex profile survives, and reconciles installs.tsv once uninstalled with CODEX_HOME', () => {
    const f = makeFixture();
    const state = join(f.dir, 'state');
    const customCodex = join(f.dir, 'custom-codex');
    const src = makeSource(f, join(f.home, '.claude/skills/gstack'));
    makeCleanPushedGitCheckout(src, f);

    const stateEnv = { GSTACK_STATE_ROOT: state };
    expect(runSetup(f, join(src, 'setup'), ['--host', 'claude'], { env: stateEnv }).status).toBe(0);
    expect(runSetup(f, join(src, 'setup'), ['--host', 'codex'], { env: { ...stateEnv, CODEX_HOME: customCodex } }).status).toBe(0);

    const baseEnv: Record<string, string> = { ...f.env, ...stateEnv };
    delete baseEnv.CODEX_HOME;

    // Interactive uninstall with CODEX_HOME unset must refuse before deleting the shared checkout.
    const refused = spawnSync('bash', [join(src, 'bin/gstack-uninstall'), '--keep-state'], {
      cwd: f.home,
      env: baseEnv,
      input: 'y\n',
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(refused.status, refused.stderr).toBe(2);
    expect(refused.stderr).toContain(`refusing to delete ${src}`);
    expect(refused.stderr).toContain(join(customCodex, 'skills'));
    expect(refused.stderr).toContain(`CODEX_HOME=${customCodex}`);

    // Custom Codex profile remains intact and executable with 0 broken symlinks.
    expect(existsSync(join(src, 'SKILL.md'))).toBe(true);
    expect(countBrokenSymlinks(join(customCodex, 'skills'))).toBe(0);
    const pathsProbe = spawnSync('bash', [join(customCodex, 'skills/gstack/bin/gstack-paths'), '--get', 'GSTACK_STATE_ROOT'], {
      cwd: f.home,
      env: baseEnv,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(pathsProbe.status, pathsProbe.stderr).toBe(0);
    expect(pathsProbe.stdout.trim()).toBe(state);
    expect(registryRows(f, state).map(row => [row[0], row[3]]).sort()).toEqual([
      ['claude', join(f.home, '.claude/skills')],
      ['codex', join(customCodex, 'skills')],
    ]);

    // Running uninstall with the custom profile active removes both and reconciles installs.tsv cleanly.
    const ok = spawnSync('bash', [join(src, 'bin/gstack-uninstall'), '--keep-state'], {
      cwd: f.home,
      env: { ...baseEnv, CODEX_HOME: customCodex },
      input: 'y\n',
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(ok.status, ok.stderr).toBe(0);
    expect(existsSync(src)).toBe(false);
    expect(existsSync(join(customCodex, 'skills/gstack'))).toBe(false);
    expect(registryRows(f, state)).toEqual([]);
  }, 120_000);

  test('shared checkout under ~/.claude/skills/gstack with both default and custom Codex profiles refuses under either active profile', () => {
    const f = makeFixture();
    const state = join(f.dir, 'state');
    const customCodex = join(f.dir, 'custom-codex');
    const src = makeSource(f, join(f.home, '.claude/skills/gstack'));
    makeCleanPushedGitCheckout(src, f);

    const stateEnv = { GSTACK_STATE_ROOT: state };
    expect(runSetup(f, join(src, 'setup'), ['--host', 'claude'], { env: stateEnv }).status).toBe(0);
    expect(runSetup(f, join(src, 'setup'), ['--host', 'codex'], { env: stateEnv }).status).toBe(0);
    expect(runSetup(f, join(src, 'setup'), ['--host', 'codex'], { env: { ...stateEnv, CODEX_HOME: customCodex } }).status).toBe(0);

    const baseEnv: Record<string, string> = { ...f.env, ...stateEnv };
    delete baseEnv.CODEX_HOME;

    const withDefault = spawnSync('bash', [join(src, 'bin/gstack-uninstall'), '--keep-state'], {
      cwd: f.home, env: baseEnv, input: 'y\n', encoding: 'utf8', timeout: 30_000,
    });
    expect(withDefault.status, withDefault.stderr).toBe(2);
    expect(withDefault.stderr).toContain(join(customCodex, 'skills'));
    expect(withDefault.stderr).toContain('move the shared checkout out first');
    expect(withDefault.stderr).not.toContain('to uninstall that Codex profile too');

    const withCustom = spawnSync('bash', [join(src, 'bin/gstack-uninstall'), '--keep-state'], {
      cwd: f.home, env: { ...baseEnv, CODEX_HOME: customCodex }, input: 'y\n', encoding: 'utf8', timeout: 30_000,
    });
    expect(withCustom.status, withCustom.stderr).toBe(2);
    expect(withCustom.stderr).toContain(join(f.home, '.codex/skills'));
    expect(withCustom.stderr).toContain('move the shared checkout out first');
    expect(withCustom.stderr).not.toContain('to uninstall that Codex profile too');

    for (const root of [join(f.home, '.codex/skills/gstack'), join(customCodex, 'skills/gstack')]) {
      expect(countBrokenSymlinks(join(root, '..'))).toBe(0);
      const probe = spawnSync('bash', [join(root, 'bin/gstack-paths'), '--get', 'GSTACK_STATE_ROOT'], {
        cwd: f.home, env: baseEnv, encoding: 'utf8', timeout: 30_000,
      });
      expect(probe.status, probe.stderr).toBe(0);
      expect(probe.stdout.trim()).toBe(state);
    }
    expect(registryRows(f, state).length).toBe(3);
  }, 150_000);

  test('gstack-config set skill_includes prints a profile-scoped command that updates only the named custom CODEX_HOME under unset or different ambient CODEX_HOME', () => {
    const f = makeFixture();
    const state = join(f.dir, 'state');
    const customCodex = join(f.dir, 'codex $work');
    const otherCodex = join(f.dir, 'other-codex');
    const src = makeSource(f, join(f.home, 'my gstack/gstack'));
    const stateEnv = { GSTACK_STATE_ROOT: state };

    expect(runSetup(f, join(src, 'setup'), ['--host', 'claude'], { env: stateEnv }).status).toBe(0);
    expect(
      runSetup(f, join(src, 'setup'), ['--host', 'codex', '--global', '--pack', 'core', '--include', ''], {
        env: { ...stateEnv, CODEX_HOME: customCodex },
      }).status,
    ).toBe(0);
    expect(existsSync(join(f.home, '.codex/skills'))).toBe(false);
    expect(existsSync(join(customCodex, 'skills/gstack-retro/SKILL.md'))).toBe(false);

    const unsetEnv: Record<string, string> = { ...f.env, ...stateEnv };
    delete unsetEnv.CODEX_HOME;

    const cfg = spawnSync('bash', [join(src, 'bin/gstack-config'), 'set', 'skill_includes', 'retro'], {
      cwd: f.home,
      env: unsetEnv,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(cfg.status, cfg.stderr).toBe(0);
    const dest = join(customCodex, 'skills');
    const prefix = `  apply to codex (${dest}): `;
    const applyLine = cfg.stdout.split('\n').find(line => line.startsWith(prefix));
    expect(applyLine, cfg.stdout).toBeDefined();
    const printedCmd = applyLine!.slice(prefix.length);
    expect(printedCmd).toContain('CODEX_HOME=');
    expect(printedCmd).toContain('./setup --host codex --global');
    expect(printedCmd).toContain('my\\ gstack');
    expect(printedCmd).toContain('codex\\ \\$work');

    // Execute the exact printed command with ambient CODEX_HOME unset.
    const runUnset = spawnSync('bash', ['-c', printedCmd], {
      cwd: f.home,
      env: unsetEnv,
      input: '',
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(runUnset.status, runUnset.stdout + runUnset.stderr).toBe(0);
    expect(existsSync(join(customCodex, 'skills/gstack-retro/SKILL.md'))).toBe(true);
    expect(existsSync(join(f.home, '.codex/skills'))).toBe(false);
    expect(registryRows(f, state).map(row => [row[0], row[3]]).sort()).toEqual([
      ['claude', join(f.home, '.claude/skills')],
      ['codex', dest],
    ]);

    // Reset custom profile back to Core and execute the exact printed command with ambient CODEX_HOME pointing elsewhere.
    expect(
      runSetup(f, join(src, 'setup'), ['--host', 'codex', '--global', '--pack', 'core', '--include', ''], {
        env: { ...stateEnv, CODEX_HOME: customCodex },
      }).status,
    ).toBe(0);
    expect(existsSync(join(customCodex, 'skills/gstack-retro/SKILL.md'))).toBe(false);

    const cfgElsewhere = spawnSync('bash', [join(src, 'bin/gstack-config'), 'set', 'skill_includes', 'retro'], {
      cwd: f.home,
      env: { ...unsetEnv, CODEX_HOME: otherCodex },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(cfgElsewhere.status, cfgElsewhere.stderr).toBe(0);
    const applyLineElsewhere = cfgElsewhere.stdout.split('\n').find(line => line.startsWith(prefix));
    expect(applyLineElsewhere, cfgElsewhere.stdout).toBeDefined();
    const printedCmdElsewhere = applyLineElsewhere!.slice(prefix.length);

    const runElsewhere = spawnSync('bash', ['-c', printedCmdElsewhere], {
      cwd: f.home,
      env: { ...unsetEnv, CODEX_HOME: otherCodex },
      input: '',
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(runElsewhere.status, runElsewhere.stdout + runElsewhere.stderr).toBe(0);
    expect(existsSync(join(customCodex, 'skills/gstack-retro/SKILL.md'))).toBe(true);
    expect(existsSync(join(f.home, '.codex/skills'))).toBe(false);
    expect(existsSync(join(otherCodex, 'skills'))).toBe(false);
    expect(registryRows(f, state).map(row => [row[0], row[3]]).sort()).toEqual([
      ['claude', join(f.home, '.claude/skills')],
      ['codex', dest],
    ]);
  }, 180_000);

  test('gstack-config preserves project-local Codex scope and pins default ~/.codex when ambient CODEX_HOME points elsewhere', () => {
    const f = makeFixture();
    const state = join(f.dir, 'state');
    const otherCodex = join(f.dir, 'other-codex');
    const stateEnv = { GSTACK_STATE_ROOT: state };

    // 1. Register a global default ~/.codex install from a global checkout.
    const globalSrc = makeSource(f, join(f.home, '.claude/skills/gstack'));
    expect(
      runSetup(f, join(globalSrc, 'setup'), ['--host', 'codex', '--pack', 'core', '--include', ''], {
        env: stateEnv,
      }).status,
    ).toBe(0);

    // 2. Register a project-local Codex install in a separate project checkout.
    const project = join(f.dir, 'my proj');
    mkdirSync(project, { recursive: true });
    expect(spawnSync('git', ['init', '-q', project], { env: f.env, encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
    const projSrc = makeSource(f, join(project, '.claude/skills/gstack'));
    expect(
      runSetup(f, join(projSrc, 'setup'), ['--host', 'codex', '--pack', 'core', '--include', ''], {
        cwd: project,
        env: stateEnv,
      }).status,
    ).toBe(0);
    const projDest = join(project, '.agents/skills');
    const defaultDest = join(f.home, '.codex/skills');
    expect(existsSync(join(projDest, 'gstack-retro/SKILL.md'))).toBe(false);
    expect(existsSync(join(defaultDest, 'gstack-retro/SKILL.md'))).toBe(false);

    const cfg = spawnSync('bash', [join(globalSrc, 'bin/gstack-config'), 'set', 'skill_includes', 'retro'], {
      cwd: f.home,
      env: { ...f.env, ...stateEnv, CODEX_HOME: otherCodex },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(cfg.status, cfg.stderr).toBe(0);

    const projPrefix = `  apply to codex (${projDest}): `;
    const defPrefix = `  apply to codex (${defaultDest}): `;
    const projLine = cfg.stdout.split('\n').find(line => line.startsWith(projPrefix));
    const defLine = cfg.stdout.split('\n').find(line => line.startsWith(defPrefix));
    expect(projLine, cfg.stdout).toBeDefined();
    expect(defLine, cfg.stdout).toBeDefined();

    const projCmd = projLine!.slice(projPrefix.length);
    const defCmd = defLine!.slice(defPrefix.length);
    // Project-local install preserves project scope (no --global, no CODEX_HOME).
    expect(projCmd).not.toContain('--global');
    expect(projCmd).not.toContain('CODEX_HOME=');
    // Default ~/.codex install explicitly pins CODEX_HOME when ambient CODEX_HOME differs.
    expect(defCmd).toContain(`CODEX_HOME=${join(f.home, '.codex')}`);
    expect(defCmd).toContain('./setup --host codex --global');

    // Execute the exact project-local command under ambient CODEX_HOME pointing elsewhere.
    const runProj = spawnSync('bash', ['-c', projCmd], {
      cwd: f.home,
      env: { ...f.env, ...stateEnv, CODEX_HOME: otherCodex },
      input: '',
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(runProj.status, runProj.stdout + runProj.stderr).toBe(0);
    expect(existsSync(join(projDest, 'gstack-retro/SKILL.md'))).toBe(true);
    expect(existsSync(join(defaultDest, 'gstack-retro/SKILL.md'))).toBe(false);
    expect(existsSync(join(otherCodex, 'skills'))).toBe(false);

    // Execute the exact default-profile command under ambient CODEX_HOME pointing elsewhere.
    const runDef = spawnSync('bash', ['-c', defCmd], {
      cwd: f.home,
      env: { ...f.env, ...stateEnv, CODEX_HOME: otherCodex },
      input: '',
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(runDef.status, runDef.stdout + runDef.stderr).toBe(0);
    expect(existsSync(join(defaultDest, 'gstack-retro/SKILL.md'))).toBe(true);
    expect(existsSync(join(otherCodex, 'skills'))).toBe(false);
  }, 180_000);

  test('gstack-config uses logical symlinked project entry for project rows and declines to emit a global command when gone', () => {
    const f = makeFixture();
    const state = join(f.dir, 'state');
    const stateEnv = { GSTACK_STATE_ROOT: state };
    const sharedCheckout = makeSource(f, join(f.dir, 'shared-src'));
    const project = join(f.dir, 'linked-proj');
    mkdirSync(join(project, '.claude/skills'), { recursive: true });
    expect(spawnSync('git', ['init', '-q', project], { env: f.env, encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
    const projEntry = join(project, '.claude/skills/gstack');
    symlinkSync(sharedCheckout, projEntry);

    // Install project-scoped Codex via the symlinked project entry.
    expect(
      runSetup(f, join(projEntry, 'setup'), ['--host', 'codex', '--pack', 'core', '--include', ''], {
        cwd: project,
        env: stateEnv,
      }).status,
    ).toBe(0);
    const projDest = join(project, '.agents/skills');
    const defaultDest = join(f.home, '.codex/skills');
    expect(existsSync(join(projDest, 'gstack-retro/SKILL.md'))).toBe(false);

    // gstack-config must print the logical project entry path, not the physical sharedCheckout.
    const cfg = spawnSync('bash', [join(sharedCheckout, 'bin/gstack-config'), 'set', 'skill_includes', 'retro'], {
      cwd: f.home,
      env: { ...f.env, ...stateEnv },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(cfg.status, cfg.stderr).toBe(0);
    const prefix = `  apply to codex (${projDest}): `;
    const line = cfg.stdout.split('\n').find(l => l.startsWith(prefix));
    expect(line, cfg.stdout).toBeDefined();
    const cmd = line!.slice(prefix.length);
    expect(cmd).toContain(projEntry);
    expect(cmd).not.toContain(sharedCheckout);
    expect(cmd).not.toContain('--global');

    // Executing the exact printed command updates the project install, NOT ~/.codex/skills.
    const apply = spawnSync('bash', ['-c', cmd], {
      cwd: f.home,
      env: { ...f.env, ...stateEnv },
      input: '',
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(apply.status, apply.stdout + apply.stderr).toBe(0);
    expect(existsSync(join(projDest, 'gstack-retro/SKILL.md'))).toBe(true);
    expect(existsSync(join(defaultDest, 'gstack-retro/SKILL.md'))).toBe(false);

    // Removing the symlinked project entry makes gstack-config decline to emit a wrong global command.
    rmSync(projEntry, { force: true });
    const cfgMissing = spawnSync('bash', [join(sharedCheckout, 'bin/gstack-config'), 'set', 'skill_includes', 'retro'], {
      cwd: f.home,
      env: { ...f.env, ...stateEnv },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(cfgMissing.status, cfgMissing.stderr).toBe(0);
    const missingLine = cfgMissing.stdout.split('\n').find(l => l.startsWith(prefix));
    expect(missingLine, cfgMissing.stdout).toBeDefined();
    expect(missingLine).toContain('project checkout entry is missing');
    expect(missingLine).not.toContain(sharedCheckout);
  }, 180_000);

  test('gstack_install_registry_rows and reconcile fail closed on an unreadable installs.tsv without overwriting it', () => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) return;
    const f = makeFixture();
    const state = join(f.dir, 'unreadable-state');
    mkdirSync(state, { recursive: true });
    const regFile = join(state, 'installs.tsv');
    const content = 'codex\tglobal\t-\t/tmp/d/skills\t/tmp/d/skills/gstack\t/tmp/src\t1.0\t-\tcommitted\t2026-12-12T00:00:00Z\n';
    writeFileSync(regFile, content, { mode: 0o600 });
    chmodSync(regFile, 0o000);
    try {
      const regLib = join(ROOT, 'bin/gstack-install-registry.sh');
      const rRows = spawnSync('bash', ['-c', `. "${regLib}" && gstack_install_registry_rows`], {
        env: { ...f.env, GSTACK_STATE_ROOT: state },
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(rRows.status).not.toBe(0);
      const rRec = spawnSync('bash', ['-c', `. "${regLib}" && gstack_install_registry_reconcile`], {
        env: { ...f.env, GSTACK_STATE_ROOT: state },
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(rRec.status).not.toBe(0);
    } finally {
      chmodSync(regFile, 0o600);
    }
    expect(readFileSync(regFile, 'utf8')).toBe(content);
  });
});
