/**
 * Tests for destination- and profile-aware non-Claude apply hints printed by
 * bin/gstack-config when disabled_skills, skill_packs, or skill_includes changes.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canRevokeReads } from './helpers/fs-caps';
import { cleanupFixtures, cleanupSeed, makeFixture, makeSource, put, runSetup } from './helpers/install-fixture';

afterEach(cleanupFixtures);
afterAll(cleanupSeed);

describe.skipIf(process.platform === 'win32')('gstack-config Codex profile apply hints', () => {
  test('gstack-config set skill_includes prints a profile-scoped command that updates only the named custom CODEX_HOME under unset, different, and matching ambient CODEX_HOME', () => {
    const f = makeFixture();
    const state = join(f.dir, 'state');
    const customCodex = join(f.dir, 'custom $profile');
    const otherCodex = join(f.dir, 'other-codex');
    const src = makeSource(f, join(f.dir, 'gstack src'));
    const stateEnv = { GSTACK_STATE_ROOT: state };

    expect(runSetup(f, join(src, 'setup'), ['--host', 'codex'], { env: { ...stateEnv, CODEX_HOME: customCodex } }).status).toBe(0);
    expect(existsSync(join(customCodex, 'skills/gstack-retro'))).toBe(false);

    const runCfgAndApply = (ambientCodex?: string) => {
      const env: Record<string, string> = { ...f.env, ...stateEnv };
      if (ambientCodex === undefined) delete env.CODEX_HOME;
      else env.CODEX_HOME = ambientCodex;
      const cfg = spawnSync('bash', [join(src, 'bin/gstack-config'), 'set', 'skill_includes', 'retro'], {
        cwd: f.home,
        env,
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(cfg.status, cfg.stderr).toBe(0);
      const prefix = `  apply to codex (${join(customCodex, 'skills')}): `;
      const applyLine = cfg.stdout.split('\n').find(line => line.startsWith(prefix));
      expect(applyLine, cfg.stdout).toBeDefined();
      const applyCmd = applyLine!.slice(prefix.length);
      expect(applyCmd).toContain('CODEX_HOME=');
      expect(applyCmd).toContain('--global');
      const applied = spawnSync('bash', ['-c', applyCmd], {
        cwd: f.home,
        env,
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(applied.status, applied.stdout + applied.stderr).toBe(0);
    };

    runCfgAndApply(undefined);
    expect(existsSync(join(customCodex, 'skills/gstack-retro/SKILL.md'))).toBe(true);
    expect(existsSync(join(f.home, '.codex/skills'))).toBe(false);

    runCfgAndApply(otherCodex);
    expect(existsSync(join(customCodex, 'skills/gstack-retro/SKILL.md'))).toBe(true);
    expect(existsSync(join(otherCodex, 'skills'))).toBe(false);
    expect(existsSync(join(f.home, '.codex/skills'))).toBe(false);

    runCfgAndApply(customCodex);
    expect(existsSync(join(customCodex, 'skills/gstack-retro/SKILL.md'))).toBe(true);
    expect(existsSync(join(f.home, '.codex/skills'))).toBe(false);
  }, 180_000);

  test('gstack-config preserves project-local Codex scope, pins default ~/.codex when ambient CODEX_HOME differs, and fails closed when a symlinked project entry is missing or repointed', () => {
    const f = makeFixture();
    const state = join(f.dir, 'state');
    const otherCodex = join(f.dir, 'other-codex');
    const sharedSrc = makeSource(f, join(f.dir, 'shared-src'));
    const otherSrc = makeSource(f, join(f.dir, 'other-src'));
    const proj = join(f.dir, 'my-proj');
    mkdirSync(join(proj, '.claude/skills'), { recursive: true });
    symlinkSync(sharedSrc, join(proj, '.claude/skills/gstack'), 'dir');

    const stateEnv = { GSTACK_STATE_ROOT: state };
    expect(runSetup(f, join(sharedSrc, 'setup'), ['--host', 'codex'], { env: stateEnv }).status).toBe(0);
    expect(runSetup(f, join(proj, '.claude/skills/gstack/setup'), ['--host', 'codex'], { env: stateEnv }).status).toBe(0);

    const cfgEnv: Record<string, string> = { ...f.env, ...stateEnv, CODEX_HOME: otherCodex };
    const cfg = spawnSync('bash', [join(sharedSrc, 'bin/gstack-config'), 'set', 'skill_includes', 'retro'], {
      cwd: f.home,
      env: cfgEnv,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(cfg.status, cfg.stderr).toBe(0);

    const projPrefix = `  apply to codex (${join(proj, '.agents/skills')}): `;
    const defPrefix = `  apply to codex (${join(f.home, '.codex/skills')}): `;
    const projLine = cfg.stdout.split('\n').find(l => l.startsWith(projPrefix));
    const defLine = cfg.stdout.split('\n').find(l => l.startsWith(defPrefix));
    expect(projLine, cfg.stdout).toBeDefined();
    expect(defLine, cfg.stdout).toBeDefined();

    const projCmd = projLine!.slice(projPrefix.length);
    const defCmd = defLine!.slice(defPrefix.length);
    expect(projCmd).toContain(join(proj, '.claude/skills/gstack'));
    expect(projCmd).not.toContain('--global');
    expect(projCmd).not.toContain('CODEX_HOME=');
    expect(defCmd).toContain(`CODEX_HOME=${join(f.home, '.codex')}`);
    expect(defCmd).toContain('--global');

    const projApplied = spawnSync('bash', ['-c', projCmd], { cwd: f.home, env: cfgEnv, encoding: 'utf8', timeout: 60_000 });
    expect(projApplied.status, projApplied.stdout + projApplied.stderr).toBe(0);
    const defApplied = spawnSync('bash', ['-c', defCmd], { cwd: f.home, env: cfgEnv, encoding: 'utf8', timeout: 60_000 });
    expect(defApplied.status, defApplied.stdout + defApplied.stderr).toBe(0);
    expect(existsSync(join(proj, '.agents/skills/gstack-retro/SKILL.md'))).toBe(true);
    expect(existsSync(join(f.home, '.codex/skills/gstack-retro/SKILL.md'))).toBe(true);
    expect(existsSync(join(otherCodex, 'skills'))).toBe(false);

    // Removing the symlinked project checkout entry must fail closed on disabled_skills too.
    rmSync(join(proj, '.claude/skills/gstack'));
    const cfgMissing = spawnSync('bash', [join(sharedSrc, 'bin/gstack-config'), 'set', 'disabled_skills', 'retro'], {
      cwd: f.home,
      env: cfgEnv,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(cfgMissing.status, cfgMissing.stderr).toBe(0);
    const missingLine = cfgMissing.stdout.split('\n').find(l => l.startsWith(projPrefix));
    expect(missingLine, cfgMissing.stdout).toContain(`project checkout entry is missing; restore ${proj}/.claude/skills/gstack and re-run ./setup --host codex`);
    expect(missingLine!).not.toContain(`cd ${sharedSrc}`);

    // Repointing the symlink to a different checkout must still fail closed on skill_packs.
    symlinkSync(otherSrc, join(proj, '.claude/skills/gstack'), 'dir');
    const cfgMismatch = spawnSync('bash', [join(sharedSrc, 'bin/gstack-config'), 'set', 'skill_packs', 'core'], {
      cwd: f.home,
      env: cfgEnv,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(cfgMismatch.status, cfgMismatch.stderr).toBe(0);
    const mismatchLine = cfgMismatch.stdout.split('\n').find(l => l.startsWith(projPrefix));
    expect(mismatchLine, cfgMismatch.stdout).toContain('project checkout entry is missing');
    expect(mismatchLine!).not.toContain(`cd ${sharedSrc}`);
  }, 180_000);

  test('gstack-config preserves --global for vendored global Codex installs and resolves .agents/skills/gstack project checkouts', () => {
    const f = makeFixture();
    const state = join(f.dir, 'state');
    const vendoredSrc = makeSource(f, join(f.dir, 'vendored proj/.claude/skills/gstack'));
    const stateEnv = { GSTACK_STATE_ROOT: state };

    expect(runSetup(f, join(vendoredSrc, 'setup'), ['--host', 'codex', '--global'], { env: stateEnv }).status).toBe(0);
    expect(existsSync(join(f.home, '.codex/skills/gstack-retro'))).toBe(false);

    const cfgEnv: Record<string, string> = { ...f.env, ...stateEnv };
    delete cfgEnv.CODEX_HOME;
    const cfg = spawnSync('bash', [join(vendoredSrc, 'bin/gstack-config'), 'set', 'skill_includes', 'retro'], {
      cwd: f.home,
      env: cfgEnv,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(cfg.status, cfg.stderr).toBe(0);
    const defPrefix = `  apply to codex (${join(f.home, '.codex/skills')}): `;
    const defLine = cfg.stdout.split('\n').find(l => l.startsWith(defPrefix));
    expect(defLine, cfg.stdout).toBeDefined();
    const defCmd = defLine!.slice(defPrefix.length);
    expect(defCmd).toContain('--global');
    expect(defCmd).not.toContain('CODEX_HOME=');

    const applied = spawnSync('bash', ['-c', defCmd], { cwd: f.home, env: cfgEnv, encoding: 'utf8', timeout: 60_000 });
    expect(applied.status, applied.stdout + applied.stderr).toBe(0);
    expect(existsSync(join(f.home, '.codex/skills/gstack-retro/SKILL.md'))).toBe(true);
    expect(existsSync(join(f.dir, 'vendored proj/.agents/skills'))).toBe(false);

    // Project-local checkout directly under <proj>/.agents/skills/gstack resolves to that entry.
    const agentsProj = join(f.dir, 'agents-proj');
    const agentsCheckout = join(agentsProj, '.agents/skills/gstack');
    put(join(agentsCheckout, 'setup'), '#!/usr/bin/env bash\nexit 0\n', 0o755);
    put(
      join(state, 'installs.tsv'),
      `codex\tproject\t${agentsProj}\t${join(agentsProj, '.agents/skills')}\t${agentsCheckout}\t${agentsCheckout}\t1.0.0\t-\tcommitted\t2026-01-01T00:00:00Z\n`,
    );
    const cfgAgents = spawnSync('bash', [join(vendoredSrc, 'bin/gstack-config'), 'set', 'skill_includes', 'skillify'], {
      cwd: f.home,
      env: cfgEnv,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(cfgAgents.status, cfgAgents.stderr).toBe(0);
    expect(cfgAgents.stdout).toContain(
      `  apply to codex (${join(agentsProj, '.agents/skills')}): cd ${agentsCheckout} && ./setup --host codex`,
    );

    // Symlinked project directory prefers the logical dest-derived entry so re-running setup updates the same row key.
    const realProj = join(f.dir, 'real-proj');
    const linkProj = join(f.dir, 'link-proj');
    const realCheckout = join(realProj, '.claude/skills/gstack');
    put(join(realCheckout, 'setup'), '#!/usr/bin/env bash\nexit 0\n', 0o755);
    symlinkSync(realProj, linkProj, 'dir');
    put(
      join(state, 'installs.tsv'),
      `codex\tproject\t${realProj}\t${join(linkProj, '.agents/skills')}\t${join(linkProj, '.agents/skills/gstack')}\t${realCheckout}\t1.0.0\t-\tcommitted\t2026-01-01T00:00:00Z\n`,
    );
    const cfgLink = spawnSync('bash', [join(vendoredSrc, 'bin/gstack-config'), 'set', 'skill_includes', 'retro'], {
      cwd: f.home,
      env: cfgEnv,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(cfgLink.status, cfgLink.stderr).toBe(0);
    expect(cfgLink.stdout).toContain(
      `  apply to codex (${join(linkProj, '.agents/skills')}): cd ${join(linkProj, '.claude/skills/gstack')} && ./setup --host codex`,
    );
  }, 180_000);

  test('gstack-config handles trailing slashes, ambient/caller CODEX_HOME, non-skills destinations, non-Codex hosts, missing project labels, and shell metacharacters', () => {
    const f = makeFixture();
    const state = join(f.dir, 'state');
    const src = makeSource(f, join(f.dir, 'src'));
    const globalSrc = join(f.home, '.claude/skills/gstack');
    const vendoredSrc = join(f.dir, 'my proj/.claude/skills/gstack');
    const customTrailing = join(f.dir, 'custom-trailing');
    const customDouble = join(f.dir, 'custom-double');
    const weirdDest = join(f.dir, 'weird/custom');
    const derivedProj = join(f.dir, 'derived-proj');

    // Directory with spaces, single quote, $, and semicolon plus a stub setup script.
    const specialSrc = join(f.dir, "it's $src; end");
    const specialProfile = join(f.dir, "prof's $home; ok");
    const markerFile = join(f.dir, 'stub-ran.txt');
    put(
      join(specialSrc, 'setup'),
      '#!/usr/bin/env bash\nprintf \'PWD=%s\\nCODEX_HOME=%s\\nARGS=%s\\n\' "$PWD" "${CODEX_HOME:-}" "$*" > "${GSTACK_TEST_MARKER}"\n',
      0o755,
    );

    const rows = [
      `claude\tglobal\t-\t${join(f.home, '.claude/skills')}\t${globalSrc}\t${globalSrc}\t1.0.0\tfalse\tcommitted\t2026-01-01T00:00:00Z`,
      `codex\tglobal\t-\t${join(f.home, '.codex/skills')}\t${join(f.home, '.codex/skills/gstack')}\t${globalSrc}\t1.0.0\t-\tcommitted\t2026-01-01T00:00:00Z`,
      `codex\tglobal\t-\t${customTrailing}/skills/\t${customTrailing}/skills/gstack\t${globalSrc}\t1.0.0\t-\tcommitted\t2026-01-01T00:00:00Z`,
      `codex\tglobal\t-\t${customDouble}//skills\t${customDouble}/skills/gstack\t${globalSrc}\t1.0.0\t-\tcommitted\t2026-01-01T00:00:00Z`,
      `codex\tglobal\t-\t${weirdDest}\t${weirdDest}/gstack\t${globalSrc}\t1.0.0\t-\tcommitted\t2026-01-01T00:00:00Z`,
      `codex\tglobal\t-\t${weirdDest}-v\t${weirdDest}-v/gstack\t${vendoredSrc}\t1.0.0\t-\tcommitted\t2026-01-01T00:00:00Z`,
      `factory\tglobal\t-\t${join(f.home, '.factory/skills')}\t${join(f.home, '.factory/skills/gstack')}\t${vendoredSrc}\t1.0.0\t-\tcommitted\t2026-01-01T00:00:00Z`,
      `codex\tglobal\t-\t${specialProfile}/skills\t${specialProfile}/skills/gstack\t${specialSrc}\t1.0.0\t-\tcommitted\t2026-01-01T00:00:00Z`,
      `codex\tproject\t-\t${join(derivedProj, '.agents/skills')}\t${join(derivedProj, '.agents/skills/gstack')}\t${src}\t1.0.0\t-\tcommitted\t2026-01-01T00:00:00Z`,
      `codex\tproject\t-\t-\t-\t${src}\t1.0.0\t-\tcommitted\t2026-01-01T00:00:00Z`,
    ].join('\n') + '\n';
    put(join(state, 'installs.tsv'), rows);

    const runCfg = (extraEnv: Record<string, string | undefined>) => {
      const env: Record<string, string> = { ...f.env, GSTACK_STATE_ROOT: state };
      for (const [k, v] of Object.entries(extraEnv)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
      }
      const r = spawnSync('bash', [join(src, 'bin/gstack-config'), 'set', 'skill_includes', 'retro'], {
        cwd: f.home,
        env,
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout;
    };

    // HOME with trailing slash and CODEX_HOME matching ~/.codex/ with trailing slash: no redundant pin.
    const outDefault = runCfg({ HOME: `${f.home}/`, CODEX_HOME: `${f.home}/.codex/` });
    expect(outDefault).not.toContain('apply to claude');
    expect(outDefault).toContain(`  apply to codex (${join(f.home, '.codex/skills')}): cd ${globalSrc} && ./setup --host codex\n`);
    expect(outDefault).toContain(`  apply to codex (${customTrailing}/skills/): cd ${globalSrc} && CODEX_HOME=${customTrailing} ./setup --host codex --global\n`);
    expect(outDefault).toContain(`  apply to codex (${customDouble}//skills): cd ${globalSrc} && CODEX_HOME=${customDouble} ./setup --host codex --global\n`);
    expect(outDefault).toContain(`  apply to codex (${weirdDest}): cd ${globalSrc} && ./setup --host codex\n`);
    expect(outDefault).toContain(`  apply to codex (${weirdDest}-v): cd ${f.dir}/my\\ proj/.claude/skills/gstack && ./setup --host codex --global\n`);
    expect(outDefault).toContain(`  apply to factory (${join(f.home, '.factory/skills')}): cd ${f.dir}/my\\ proj/.claude/skills/gstack && ./setup --host factory\n`);
    expect(outDefault).toContain(`  apply to codex (${join(derivedProj, '.agents/skills')}): project checkout entry is missing; restore ${derivedProj}/.claude/skills/gstack and re-run ./setup --host codex\n`);
    expect(outDefault).toContain('  apply to codex (-): project checkout entry is missing; restore <project>/.claude/skills/gstack and re-run ./setup --host codex\n');

    // Empty CODEX_HOME="" behaves like unset.
    const outEmpty = runCfg({ CODEX_HOME: '' });
    expect(outEmpty).toContain(`  apply to codex (${join(f.home, '.codex/skills')}): cd ${globalSrc} && ./setup --host codex\n`);

    // GSTACK_SETUP_CALLER_CODEX_HOME overrides CODEX_HOME (both empty and custom).
    const outCallerEmpty = runCfg({ CODEX_HOME: customTrailing, GSTACK_SETUP_CALLER_CODEX_HOME: '' });
    expect(outCallerEmpty).toContain(`  apply to codex (${join(f.home, '.codex/skills')}): cd ${globalSrc} && ./setup --host codex\n`);
    const outCallerCustom = runCfg({ CODEX_HOME: undefined, GSTACK_SETUP_CALLER_CODEX_HOME: customTrailing });
    expect(outCallerCustom).toContain(`  apply to codex (${join(f.home, '.codex/skills')}): cd ${globalSrc} && CODEX_HOME=${join(f.home, '.codex')} ./setup --host codex --global\n`);

    // Executing the shell-quoted special-character command passes literal paths with zero expansion/injection.
    const specialPrefix = `  apply to codex (${specialProfile}/skills): `;
    const specialLine = outDefault.split('\n').find(l => l.startsWith(specialPrefix));
    expect(specialLine, outDefault).toBeDefined();
    const specialCmd = specialLine!.slice(specialPrefix.length);
    const execSpecial = spawnSync('bash', ['-c', specialCmd], {
      cwd: f.home,
      env: { ...f.env, GSTACK_TEST_MARKER: markerFile },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(execSpecial.status, execSpecial.stdout + execSpecial.stderr).toBe(0);
    expect(readFileSync(markerFile, 'utf8')).toBe(`PWD=${specialSrc}\nCODEX_HOME=${specialProfile}\nARGS=--host codex --global\n`);
  }, 60_000);

  test('gstack-config still saves config and warns on stderr when installs.tsv is a dangling symlink, directory, or unreadable', () => {
    const f = makeFixture();
    const state = join(f.dir, 'state');
    const src = makeSource(f, join(f.dir, 'src'));
    const reg = join(state, 'installs.tsv');
    mkdirSync(state, { recursive: true });

    const runCfg = (val: string) =>
      spawnSync('bash', [join(src, 'bin/gstack-config'), 'set', 'skill_includes', val], {
        cwd: f.home,
        env: { ...f.env, GSTACK_STATE_ROOT: state },
        encoding: 'utf8',
        timeout: 30_000,
      });

    // Dangling symlink
    symlinkSync(join(f.dir, 'missing-target.tsv'), reg);
    const dangling = runCfg('retro');
    expect(dangling.status, dangling.stderr).toBe(0);
    expect(dangling.stderr).toContain('dangling symlink');
    expect(dangling.stdout).not.toContain('apply to ');
    expect(readFileSync(join(state, 'config.yaml'), 'utf8')).toContain('skill_includes: retro');
    rmSync(reg);

    // Directory instead of regular file
    mkdirSync(reg);
    const asDir = runCfg('skillify');
    expect(asDir.status, asDir.stderr).toBe(0);
    expect(asDir.stderr).toContain('install registry');
    expect(asDir.stdout).not.toContain('apply to ');
    expect(readFileSync(join(state, 'config.yaml'), 'utf8')).toContain('skill_includes: skillify');
    rmSync(reg, { recursive: true });

    // Unreadable file (when filesystem enforces chmod 0000)
    if (canRevokeReads()) {
      writeFileSync(reg, `codex\tglobal\t-\t${f.dir}/c/skills\t${f.dir}/c/skills/gstack\t${src}\t1.0\t-\tcommitted\t2026-01-01T00:00:00Z\n`);
      chmodSync(reg, 0o000);
      try {
        const unreadable = runCfg('retro');
        expect(unreadable.status, unreadable.stderr).toBe(0);
        expect(unreadable.stderr).toContain('unreadable');
        expect(unreadable.stdout).not.toContain('apply to ');
        expect(readFileSync(join(state, 'config.yaml'), 'utf8')).toContain('skill_includes: retro');
      } finally {
        chmodSync(reg, 0o600);
      }
    }
  }, 60_000);
});
