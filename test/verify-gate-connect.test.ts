/**
 * gstack-verify-gate starts on its own once a repo's CLAUDE.md declares a check
 * and the user trusts it: `--trust` connects the Stop hook at once, and ./setup
 * connects it for a check trusted before this release. Without a trusted
 * declaration nothing is connected, and a hook the user removed stays off.
 * Every case is a user's own steps through the real ./setup.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupFixtures, cleanupSeed, makeFixture, makeSource, put, runSetup, type Fixture } from './helpers/install-fixture';

afterEach(cleanupFixtures);
afterAll(cleanupSeed);

const install = (f: Fixture) => join(f.home, '.claude/skills/gstack');
const settings = (f: Fixture) => join(f.home, '.claude/settings.json');
const stopCommands = (f: Fixture): string[] => {
  const s = existsSync(settings(f)) ? JSON.parse(readFileSync(settings(f), 'utf8')) : {};
  return (s.hooks?.Stop ?? []).flatMap((g: any) => g.hooks.map((h: any) => h.command as string)).filter((c: string) => c.includes('gstack-verify-gate'));
};
const setup = (f: Fixture) => {
  const r = runSetup(f, join(install(f), 'setup'), ['--no-prefix']);
  expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
  return `${r.stdout}\n${r.stderr}`;
};
const run = (f: Fixture, bin: string, args: string[], cwd = f.home) =>
  spawnSync('bash', [join(install(f), 'bin', bin), ...args], { cwd, env: f.env, encoding: 'utf8', timeout: 60_000, input: '' });
const project = (f: Fixture) => { const dir = join(f.dir, 'project'); mkdirSync(dir, { recursive: true }); return dir; };
const declare = (f: Fixture, command: string) => put(join(project(f), 'CLAUDE.md'), `# Demo\n\n<!-- gstack:verify: ${command} -->\n`);
const trust = (f: Fixture) => { const r = run(f, 'gstack-verify-gate', ['--trust'], project(f)); expect(r.status, r.stderr).toBe(0); return r.stdout + r.stderr; };
/** The trust an older gstack recorded: a store row and no hook. */
const trustedBefore = (f: Fixture, command: string) =>
  put(join(f.home, '.gstack/verify-gate-trust'), `${project(f)}\t${createHash('sha256').update(command).digest('hex')}\n`, 0o600);
/** End a turn the way Claude Code does: run the registered Stop command. */
const endTurn = (f: Fixture) => spawnSync('sh', ['-c', stopCommands(f)[0]!],
  { cwd: project(f), env: { ...f.env, CLAUDE_PROJECT_DIR: project(f) }, encoding: 'utf8', timeout: 60_000, input: '{"stop_hook_active":false}' });
const fresh = () => { const f = makeFixture(); makeSource(f, install(f)); return f; };

describe.skipIf(process.platform === 'win32')('gstack-verify-gate connects itself', () => {
  test('new install, then the line, then trust: only trust connects it; removing the line lets turns end', () => {
    const f = fresh();
    setup(f);
    expect(stopCommands(f)).toEqual([]);

    declare(f, 'echo totals mismatch; false');
    setup(f);
    expect(stopCommands(f)).toEqual([]);

    expect(trust(f)).toContain('connected');
    expect(stopCommands(f)).toEqual([join(install(f), 'bin/gstack-verify-gate')]);
    const blocked = endTurn(f);
    expect(blocked.status).toBe(2);
    expect(blocked.stderr).toContain('totals mismatch');

    setup(f);
    expect(stopCommands(f)).toHaveLength(1);

    put(join(project(f), 'CLAUDE.md'), '# Demo\n');
    expect(endTurn(f).status).toBe(0);
  }, 240_000);

  test('upgrade: setup connects a check trusted before; an edited, untrusted command is not connected', () => {
    const f = fresh();
    declare(f, 'make evil');
    trustedBefore(f, 'make check');
    setup(f);
    expect(stopCommands(f)).toEqual([]);

    declare(f, 'make check');
    expect(setup(f)).toContain('verify-gate: connected');
    expect(stopCommands(f)).toHaveLength(1);
  }, 240_000);

  test('a hook the user removed stays off through setup and a new --trust, which says how to turn it on', () => {
    const f = fresh();
    setup(f);
    declare(f, 'true');
    trust(f);
    expect(run(f, 'gstack-settings-hook', ['remove-source', '--source', 'verify-gate']).status).toBe(0);
    expect(stopCommands(f)).toEqual([]);

    setup(f);
    expect(stopCommands(f)).toEqual([]);
    declare(f, 'true && true');
    const again = trust(f);
    expect(again).toContain('stays off');
    expect(stopCommands(f)).toEqual([]);

    const on = /^ {2}(\S.*)$/m.exec(again)![1]!;
    expect(spawnSync('sh', ['-c', on], { cwd: f.home, env: f.env, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
    expect(stopCommands(f)).toHaveLength(1);
    setup(f);
    expect(stopCommands(f)).toHaveLength(1);
  }, 240_000);

  test('upgrade: a hook added by hand and removed before this release stays off', () => {
    const f = fresh();
    setup(f);
    declare(f, 'true');
    trustedBefore(f, 'true');
    rmSync(join(f.home, '.gstack/verify-gate-hook'), { recursive: true, force: true });
    expect(run(f, 'gstack-settings-hook', ['add-event', '--event', 'Stop', '--command', join(install(f), 'bin/gstack-verify-gate'), '--source', 'verify-gate']).status).toBe(0);
    expect(run(f, 'gstack-settings-hook', ['remove-source', '--source', 'verify-gate']).status).toBe(0);
    setup(f);
    expect(stopCommands(f)).toEqual([]);
  }, 240_000);

  test('uninstall --keep-state, then install again: the trusted check is connected again', () => {
    const f = fresh();
    setup(f);
    declare(f, 'true');
    trust(f);
    const gone = run(f, 'gstack-uninstall', ['--force', '--keep-state']);
    expect(gone.status, gone.stdout + gone.stderr).toBe(0);
    expect(stopCommands(f)).toEqual([]);
    rmSync(install(f), { recursive: true, force: true });
    makeSource(f, install(f));
    setup(f);
    expect(stopCommands(f)).toHaveLength(1);
  }, 240_000);
});
