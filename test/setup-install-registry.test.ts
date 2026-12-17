/**
 * Install ownership rules (docs/ADDING_A_HOST.md "Install ownership rules"),
 * exercised through the real ./setup, gstack-relink, gstack-config and
 * gstack-uninstall against throwaway checkouts and HOMEs.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canRevokeReads, canRevokeWrites } from './helpers/fs-caps';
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

  test('disabled_skills preserves user files inside a mixed real host skill dir instead of rm -rf', () => {
    const f = makeFixture();
    const src = makeSource(f, join(f.home, '.claude/skills/gstack'));
    expect(runSetup(f, join(src, 'setup'), ['--host', 'codex', '--no-prefix', '--pack', 'full']).status).toBe(0);
    const codexMakePdf = join(f.home, '.codex/skills/gstack-make-pdf');
    rmSync(codexMakePdf, { recursive: true, force: true });
    mkdirSync(codexMakePdf, { recursive: true });
    writeFileSync(join(codexMakePdf, 'SKILL.md'), '<!-- AUTO-GENERATED from make-pdf/SKILL.md.tmpl -->\n<!-- Regenerate: bun run gen:skill-docs -->\n');
    writeFileSync(join(codexMakePdf, 'my-notes.md'), 'keep my personal notes\n');

    const config = (...args: string[]) => spawnSync('bash', [join(src, 'bin/gstack-config'), 'set', 'disabled_skills', ...args], { cwd: f.home, env: f.env, encoding: 'utf8', timeout: 30_000 });
    expect(config('make-pdf').status).toBe(0);

    const refresh = runSetup(f, join(src, 'setup'), ['--host', 'codex', '--no-prefix', '--pack', 'full']);
    expect(refresh.status, refresh.stdout + refresh.stderr).toBe(0);
    expect(existsSync(join(codexMakePdf, 'SKILL.md'))).toBe(false);
    expect(readFileSync(join(codexMakePdf, 'my-notes.md'), 'utf8')).toBe('keep my personal notes\n');
  }, 120_000);

  test('disabled_skills removes relocated GSTACK_STATE_ROOT/render symlink, keeps foreign symlink, and leaves self-hosted render dir intact', () => {
    const f = makeFixture();
    const customState = join(f.home, 'relocated-state-root');
    mkdirSync(customState, { recursive: true });
    const customEnv = { ...f.env, GSTACK_STATE_ROOT: customState };
    const src = makeSource(f, join(f.home, '.claude/skills/gstack'));
    expect(runSetup(f, join(src, 'setup'), ['--host', 'codex', '--no-prefix', '--pack', 'full'], { env: customEnv }).status).toBe(0);

    // 1. Relocated render symlink (state root does not end in /.gstack) must be removed when disabled.
    const relocatedRenderSkill = join(customState, 'render/installs/codex-custom/gstack-make-pdf');
    mkdirSync(relocatedRenderSkill, { recursive: true });
    writeFileSync(join(relocatedRenderSkill, 'SKILL.md'), '<!-- AUTO-GENERATED from make-pdf/SKILL.md.tmpl -->\n<!-- Regenerate: bun run gen:skill-docs -->\n');
    const codexMakePdf = join(f.home, '.codex/skills/gstack-make-pdf');
    rmSync(codexMakePdf, { recursive: true, force: true });
    symlinkSync(relocatedRenderSkill, codexMakePdf);

    // 2. Foreign symlink under a disabled skill name must be kept untouched.
    const foreignSkill = join(f.home, 'my-foreign-pair-agent');
    mkdirSync(foreignSkill, { recursive: true });
    writeFileSync(join(foreignSkill, 'SKILL.md'), '# my own skill\n');
    const codexPair = join(f.home, '.codex/skills/gstack-pair-agent');
    rmSync(codexPair, { recursive: true, force: true });
    symlinkSync(foreignSkill, codexPair);

    const config = (...args: string[]) => spawnSync('bash', [join(src, 'bin/gstack-config'), 'set', 'disabled_skills', ...args], { cwd: f.home, env: customEnv, encoding: 'utf8', timeout: 30_000 });
    expect(config('make-pdf,pair-agent').status).toBe(0);

    const refresh = runSetup(f, join(src, 'setup'), ['--host', 'codex', '--no-prefix', '--pack', 'full'], { env: customEnv });
    expect(refresh.status, refresh.stdout + refresh.stderr).toBe(0);
    expect(existsSync(codexMakePdf)).toBe(false);
    expect(lstatSync(codexPair).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(foreignSkill, 'SKILL.md'), 'utf8')).toBe('# my own skill\n');

    // 3. Self-hosted repo-local Codex install (cwd=<src>, skills_dir=<src>/.agents/skills) must never delete <src>/.agents/skills/gstack-make-pdf.
    expect(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: src, env: customEnv, encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
    const selfHost = runSetup(f, join(src, 'setup'), ['--host', 'codex', '--no-prefix', '--pack', 'full'], {
      cwd: src,
      env: customEnv,
    });
    expect(selfHost.status, selfHost.stdout + selfHost.stderr).toBe(0);
    expect(existsSync(join(src, '.agents/skills/gstack-make-pdf/SKILL.md'))).toBe(true);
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

    expect(runFmt([projSrc, 'codex', 'global', join(home, '.codex/skills')])).toBe(
      `cd ${f.dir}/my\\ proj/.claude/skills/gstack && ./setup --host codex --global`,
    );
    expect(runFmt([projSrc, 'codex', 'project', join(f.dir, 'my proj/.agents/skills')], customProfile)).toBe(
      `cd ${f.dir}/my\\ proj/.claude/skills/gstack && ./setup --host codex`,
    );
    expect(runFmt([globalSrc, 'codex', 'global', `${customProfile}/skills/`])).toBe(
      `cd ${globalSrc} && CODEX_HOME=${f.dir}/custom\\ \\$profile ./setup --host codex --global`,
    );
    expect(runFmt([globalSrc, 'codex', 'global', join(home, '.codex/skills')])).toBe(
      `cd ${globalSrc} && ./setup --host codex`,
    );
    expect(runFmt([globalSrc, 'codex', 'global', join(home, '.codex/skills')], customProfile)).toBe(
      `cd ${globalSrc} && CODEX_HOME=${join(home, '.codex')} ./setup --host codex --global`,
    );
    expect(runFmt([globalSrc, 'codex', 'global', join(f.dir, 'weird/custom')])).toBe(
      `cd ${globalSrc} && ./setup --host codex`,
    );
    expect(runFmt([projSrc, 'factory', 'global', join(home, '.factory/skills')])).toBe(
      `cd ${f.dir}/my\\ proj/.claude/skills/gstack && ./setup --host factory`,
    );
  });

  test('gstack_install_setup_command resolves Project B symlinked to Project A vendored checkout and fails closed when gone', () => {
    const f = makeFixture();
    const projA = join(f.dir, 'projA');
    const projB = join(f.dir, 'projB');
    const vendoredA = join(projA, '.claude/skills/gstack');
    mkdirSync(vendoredA, { recursive: true });
    writeFileSync(join(vendoredA, 'setup'), '#!/usr/bin/env bash\n');
    mkdirSync(join(projB, '.claude/skills'), { recursive: true });
    const linkB = join(projB, '.claude/skills/gstack');
    symlinkSync(vendoredA, linkB, 'dir');
    const rootB = join(projB, '.agents/skills/gstack');
    const run = () => bash(`. "${helper}"; gstack_install_setup_command '${vendoredA}' codex project '${join(projB, '.agents/skills')}' '' '${rootB}' '${projB}'`, { HOME: f.home });
    const ok = run();
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toBe(`cd ${linkB} && ./setup --host codex`);
    rmSync(linkB);
    expect(run().status).not.toBe(0);
  });

  test.skipIf(!canRevokeReads())('gstack_install_registry rows, upsert, remove, and reconcile fail closed on unreadable installs.tsv or 0400 state dir', () => {
    const f = makeFixture();
    const state = join(f.dir, 'state');
    const reg = join(state, 'installs.tsv');
    mkdirSync(state, { recursive: true });
    const content = `codex\tglobal\t-\t${f.dir}/c/skills\t${f.dir}/c/skills/gstack\t${f.dir}/src\t1.0\ttrue\tcommitted\t2026-01-01T00:00:00Z\n`;
    writeFileSync(reg, content, { mode: 0o600 });
    chmodSync(reg, 0o000);
    try {
      expect(bash(`. "${helper}"; GSTACK_STATE_ROOT="${state}"; gstack_install_registry_rows`).status).not.toBe(0);
      expect(bash(`. "${helper}"; GSTACK_STATE_ROOT="${state}"; gstack_install_registry_upsert claude global - /d /r /s 1.0 - committed`).status).not.toBe(0);
      expect(bash(`. "${helper}"; GSTACK_STATE_ROOT="${state}"; gstack_install_registry_remove codex "${f.dir}/c/skills"`).status).not.toBe(0);
      expect(bash(`. "${helper}"; GSTACK_STATE_ROOT="${state}"; gstack_install_registry_reconcile`).status).not.toBe(0);
    } finally {
      chmodSync(reg, 0o600);
    }
    expect(readFileSync(reg, 'utf8')).toBe(content);
    chmodSync(state, 0o400);
    try {
      expect(bash(`. "${helper}"; GSTACK_STATE_ROOT="${state}"; gstack_install_registry_rows`).status).not.toBe(0);
      expect(bash(`. "${helper}"; GSTACK_STATE_ROOT="${state}"; gstack_install_registry_reconcile`).status).not.toBe(0);
    } finally {
      chmodSync(state, 0o700);
    }
    expect(readFileSync(reg, 'utf8')).toBe(content);
  });

  test.skipIf(!canRevokeReads() || process.platform === 'win32')('fails closed on unsearchable 0600 ancestor dir, dangling symlinked state root, and dangling installs.tsv', () => {
    const f = makeFixture();
    const parent = join(f.dir, 'locked-parent');
    const state = join(parent, 'state');
    const reg = join(state, 'installs.tsv');
    mkdirSync(state, { recursive: true });
    const content = `codex\tglobal\t-\t${f.dir}/c/skills\t${f.dir}/c/skills/gstack\t${f.dir}/src\t1.0\ttrue\tcommitted\t2026-01-01T00:00:00Z\n`;
    writeFileSync(reg, content, { mode: 0o600 });

    // Unsearchable 0600 ancestor directory must fail closed across rows, upsert, remove, reconcile.
    chmodSync(parent, 0o600);
    try {
      expect(bash(`. "${helper}"; GSTACK_STATE_ROOT="${state}"; gstack_install_registry_rows`).status).not.toBe(0);
      expect(bash(`. "${helper}"; GSTACK_STATE_ROOT="${state}"; gstack_install_registry_upsert claude global - /d /r /s 1.0 - committed`).status).not.toBe(0);
      expect(bash(`. "${helper}"; GSTACK_STATE_ROOT="${state}"; gstack_install_registry_remove codex "${f.dir}/c/skills"`).status).not.toBe(0);
      expect(bash(`. "${helper}"; GSTACK_STATE_ROOT="${state}"; gstack_install_registry_reconcile`).status).not.toBe(0);
    } finally {
      chmodSync(parent, 0o700);
    }
    expect(readFileSync(reg, 'utf8')).toBe(content);

    // Dangling symlinked state root (both bare and with trailing slash) must fail closed.
    const danglingState = join(f.dir, 'dangling-state');
    symlinkSync(join(f.dir, 'does-not-exist'), danglingState, 'dir');
    for (const rootArg of [danglingState, `${danglingState}/`]) {
      expect(bash(`. "${helper}"; GSTACK_STATE_ROOT="${rootArg}"; gstack_install_registry_rows`).status).not.toBe(0);
      expect(bash(`. "${helper}"; GSTACK_STATE_ROOT="${rootArg}"; gstack_install_registry_remove codex /d`).status).not.toBe(0);
      expect(bash(`. "${helper}"; GSTACK_STATE_ROOT="${rootArg}"; gstack_install_registry_reconcile`).status).not.toBe(0);
    }

    // Dangling symlink installs.tsv must fail closed (never treated as absent).
    const state2 = join(f.dir, 'state-dangling-tsv');
    mkdirSync(state2, { recursive: true });
    symlinkSync(join(f.dir, 'missing-target.tsv'), join(state2, 'installs.tsv'));
    expect(bash(`. "${helper}"; GSTACK_STATE_ROOT="${state2}"; gstack_install_registry_rows`).status).not.toBe(0);
    expect(bash(`. "${helper}"; GSTACK_STATE_ROOT="${state2}"; gstack_install_registry_upsert claude global - /d /r /s 1.0 - committed`).status).not.toBe(0);
    expect(bash(`. "${helper}"; GSTACK_STATE_ROOT="${state2}"; gstack_install_registry_remove codex /d`).status).not.toBe(0);
    expect(bash(`. "${helper}"; GSTACK_STATE_ROOT="${state2}"; gstack_install_registry_reconcile`).status).not.toBe(0);
  });

  test.skipIf(process.platform === 'win32')('upsert propagates awk failure without wiping existing rows and handles backslash paths literally via ENVIRON', () => {
    const f = makeFixture();
    const state = join(f.dir, 'state');
    const reg = join(state, 'installs.tsv');
    mkdirSync(state, { recursive: true });
    const rowA = `claude\tglobal\t-\t${f.dir}/a/skills\t${f.dir}/a/skills/gstack\t${f.dir}/src\t1.0\ttrue\tcommitted\t2026-01-01T00:00:00Z`;
    const bsDest = `${f.dir}/weird\\t\\npath/skills`;
    const rowB = `codex\tglobal\t-\t${bsDest}\t${bsDest}/gstack\t${f.dir}/src\t1.0\ttrue\t${f.dir}/render\t2026-01-01T00:00:00Z`;
    writeFileSync(reg, `${rowA}\n${rowB}\n`, { mode: 0o600 });

    // 1. Failing awk must abort upsert non-zero and preserve all existing rows untouched.
    const fakeBin = join(f.dir, 'fake-bin');
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, 'awk'), '#!/usr/bin/env bash\nexit 17\n', { mode: 0o755 });
    const failedUpsert = bash(
      `PATH="${fakeBin}:$PATH"; . "${helper}"; GSTACK_STATE_ROOT="${state}"; gstack_install_registry_upsert kiro global - /k /k/gstack /src 2.0 - committed`,
    );
    expect(failedUpsert.status).not.toBe(0);
    expect(readFileSync(reg, 'utf8')).toBe(`${rowA}\n${rowB}\n`);

    // 2. Backslash sequences in destination (\\t, \\n) must match literally on upsert, render_for, and remove (no duplicate rows).
    const bsUpsert = bash(
      `. "${helper}"; GSTACK_STATE_ROOT="${state}"; gstack_install_registry_upsert codex global - '${bsDest}' '${bsDest}/gstack' '${f.dir}/src' 2.0 true '${f.dir}/render2'`,
    );
    expect(bsUpsert.status, bsUpsert.stderr).toBe(0);
    const afterUpsert = readFileSync(reg, 'utf8').trim().split('\n');
    expect(afterUpsert.length).toBe(2);
    expect(afterUpsert.filter(l => l.startsWith('codex\t')).length).toBe(1);
    expect(afterUpsert.find(l => l.startsWith('codex\t'))).toContain('\t2.0\t');

    const renderOut = bash(
      `. "${helper}"; GSTACK_STATE_ROOT="${state}"; gstack_install_render_for codex '${bsDest}'`,
    );
    expect(renderOut.status, renderOut.stderr).toBe(0);
    expect(renderOut.stdout.trim()).toBe(`${f.dir}/render2`);

    const bsRemove = bash(
      `. "${helper}"; GSTACK_STATE_ROOT="${state}"; gstack_install_registry_remove codex '${bsDest}'`,
    );
    expect(bsRemove.status, bsRemove.stderr).toBe(0);
    const afterRemove = readFileSync(reg, 'utf8').trim().split('\n');
    expect(afterRemove).toEqual([rowA]);
  });

  test.skipIf(!canRevokeWrites())('_gstack_registry_lock fails fast on an unwritable state directory', () => {
    const f = makeFixture();
    const state = join(f.dir, 'state');
    mkdirSync(state, { recursive: true });
    chmodSync(state, 0o500);
    try {
      const t0 = Date.now();
      const r = bash(`. "${helper}"; GSTACK_STATE_ROOT="${state}"; _gstack_registry_lock`);
      // gstack-timing-ok: detects 10s spin regression when the state directory is unwritable
      expect(Date.now() - t0).toBeLessThan(3_000);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('cannot write');
    } finally {
      chmodSync(state, 0o700);
    }
  });
});

describe.skipIf(process.platform === 'win32')('multi-profile Codex uninstall safety', () => {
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
    expect(existsSync(join(src, 'SKILL.md'))).toBe(true);
    expect(existsSync(join(customCodex, 'skills/gstack/SKILL.md'))).toBe(true);
    expect(countBrokenSymlinks(join(customCodex, 'skills'))).toBe(0);

    expect(registryRows(f, state).length).toBe(2);
    const cleaned = spawnSync('bash', [join(src, 'bin/gstack-uninstall'), '--force', '--keep-state'], {
      cwd: f.home,
      env: { ...baseEnv, CODEX_HOME: customCodex },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(cleaned.status, cleaned.stderr).toBe(0);
    expect(existsSync(src)).toBe(false);
    expect(existsSync(join(customCodex, 'skills/gstack'))).toBe(false);
    expect(registryRows(f, state)).toEqual([]);
  }, 120_000);
});
