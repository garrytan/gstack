/**
 * bin/gstack-gbrain-notice.sh: gbrain installed after gstack. The next skill
 * start (or the end of the skill that installed it) notices, and the planning
 * skills get their gbrain steps without another ./setup. Removing gbrain takes
 * the steps out again. While nothing changed, no process is started. Every case
 * is a user's own steps through the real ./setup, gstack-skill-start, detection
 * and render.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupFixtures, cleanupSeed, makeFixture, makeSource, put, runSetup, type Fixture } from './helpers/install-fixture';

afterEach(cleanupFixtures);
afterAll(cleanupSeed);

const HELP = '## Brain Context Load';
const install = (f: Fixture) => join(f.home, '.claude/skills/gstack');
const state = (f: Fixture, name: string) => join(f.home, '.gstack', name);
const skill = (f: Fixture) => readFileSync(join(f.home, '.claude/skills/plan-eng-review/SKILL.md'), 'utf8');
const setup = (f: Fixture) => { const r = runSetup(f, join(install(f), 'setup'), ['--no-prefix']); expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0); };
const bin = (f: Fixture, name: string, args: string[], env: Record<string, string> = {}) => {
  const r = spawnSync(join(f.home, '.claude/skills/gstack/bin', name), args, { cwd: f.home, env: { ...f.env, ...env }, encoding: 'utf8', timeout: 60_000, input: '' });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
};
const start = (f: Fixture, env?: Record<string, string>) => bin(f, 'gstack-skill-start', ['--skill', 'plan-eng-review'], env);
/** What one check starts in the background: empty when nothing changed. */
const started = (f: Fixture) => {
  const root = install(f);
  const r = spawnSync('bash', ['-c', '. "$1"; gstack_gbrain_notice "$2" "$3" >/dev/null; jobs -p', 'notice', join(root, 'bin/gstack-gbrain-notice.sh'), join(root, 'bin'), state(f, '')], { cwd: f.home, env: f.env, encoding: 'utf8', timeout: 60_000 });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
};
const addGbrain = (f: Fixture, sources = `echo '{"sources":[]}'`) => {
  put(join(f.commands, 'gbrain'), `#!/bin/sh\ncase "$*" in\n  --version*) echo 'gbrain 0.41.20' ;;\n  'sources list'*) ${sources} ;;\n  *) echo '{}' ;;\nesac\n`, 0o755);
  if (!existsSync(join(f.home, '.gbrain/config.json'))) put(join(f.home, '.gbrain/config.json'), '{"engine":"pglite"}\n');
};
const settled = (f: Fixture, status = 'ok', end = 'done') => {
  const read = (name: string) => (existsSync(state(f, name)) ? readFileSync(state(f, name), 'utf8') : '');
  for (let i = 0; i < 600; i++) {
    if (read('.gbrain-refresh').startsWith(`${end}\n`) && read('gbrain-detection.json').includes(`"gbrain_local_status": "${status}"`)) return;
    Bun.sleepSync(100);
  }
  throw new Error('the background refresh never finished');
};
const checked = (f: Fixture) => statSync(state(f, 'gbrain-detection.json')).mtimeMs;
const fresh = () => { const f = makeFixture(); makeSource(f, install(f)); return f; };

describe.skipIf(process.platform === 'win32')('gbrain installed after gstack', () => {
  test('new install, gbrain added later, then removed: the next skill start follows each time', () => {
    const f = fresh();
    setup(f);
    expect(skill(f)).not.toContain(HELP);
    expect(start(f)).not.toContain('GBRAIN_HELP');
    expect(existsSync(state(f, '.gbrain-refresh'))).toBe(false);

    addGbrain(f);
    expect(start(f)).toContain('GBRAIN_HELP: found gbrain');
    settled(f);
    expect(skill(f)).toContain(HELP);

    const at = checked(f);
    expect(started(f)).toBe('');
    expect(start(f)).not.toContain('GBRAIN_HELP');
    expect(start(f, { PATH: `${join(f.home, 'no-gbrain')}:${process.env.PATH}`, GSTACK_SKIP_ASIDE: '1' })).not.toContain('GBRAIN_HELP');
    expect(checked(f)).toBe(at);
    expect(skill(f)).toContain(HELP);

    const section = /Read `([^`]+\/sections\/review-sections\.md)`/.exec(skill(f))![1]!;
    expect(section).toContain('/render/claude/');
    rmSync(join(f.commands, 'gbrain'));
    start(f);
    settled(f, 'no-cli');
    expect(skill(f)).not.toContain(HELP);
    expect(existsSync(section), 'the skill that was running keeps the section files it was told to read').toBe(true);
    expect(readFileSync(section, 'utf8')).not.toContain('gbrain put');
  }, 240_000);

  test('the end of the skill that installed gbrain already turns the steps on', () => {
    const f = fresh();
    setup(f);
    addGbrain(f);
    bin(f, 'gstack-skill-end', ['--skill', 'setup-gbrain', '--outcome', 'success']);
    settled(f);
    expect(skill(f)).toContain(HELP);
    expect(start(f)).not.toContain('GBRAIN_HELP');
  }, 240_000);

  test('a gbrain that does not work is not checked at every start; a fixed config is checked at once', () => {
    const f = fresh();
    setup(f);
    addGbrain(f, `echo 'invalid config' >&2; exit 1`);
    start(f);
    settled(f, 'broken-config');
    expect(skill(f)).not.toContain(HELP);
    const at = checked(f);
    expect(start(f)).not.toContain('GBRAIN_HELP');
    expect(started(f)).toBe('');
    expect(checked(f)).toBe(at);

    addGbrain(f);
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(f.home, '.gbrain/config.json'), later, later);
    expect(started(f)).not.toBe('');
    settled(f);
    expect(skill(f)).toContain(HELP);
  }, 240_000);

  test('a refresh that was killed half way runs again at the next start', () => {
    const f = fresh();
    setup(f);
    addGbrain(f);
    const gone = spawnSync('sh', ['-c', 'echo $$'], { encoding: 'utf8', timeout: 10_000 }).stdout.trim();
    put(state(f, '.gbrain-refresh'), `${gone}\n${join(f.commands, 'gbrain')}|${join(f.home, '.gbrain/config.json')}\n`);
    start(f);
    settled(f);
    expect(skill(f)).toContain(HELP);
  }, 240_000);

  test('a refresh that saved its check but was killed before the skills changed, or whose render failed, is finished later', () => {
    const f = fresh();
    setup(f);
    addGbrain(f);
    const generator = join(install(f), 'scripts/gen-skill-docs.ts');
    renameSync(generator, `${generator}.away`);
    start(f);
    settled(f, 'ok', 'failed');
    expect(skill(f)).not.toContain(HELP);
    expect(started(f)).toBe('');
    renameSync(`${generator}.away`, generator);

    const mark = state(f, '.gbrain-refresh');
    const failed = readFileSync(mark, 'utf8');
    const hourAgo = Date.now() / 1000 - 61 * 60;
    utimesSync(join(f.home, '.gbrain/config.json'), hourAgo - 60, hourAgo - 60);
    utimesSync(mark, hourAgo, hourAgo);
    start(f);
    settled(f);
    expect(skill(f)).toContain(HELP);

    setup(f);
    const gone = spawnSync('sh', ['-c', 'echo $$'], { encoding: 'utf8', timeout: 10_000 }).stdout.trim();
    put(mark, failed.replace('failed', gone));
    const at = checked(f);
    start(f);
    settled(f);
    expect(checked(f)).toBeGreaterThan(at);
    expect(started(f)).toBe('');
  }, 240_000);

  test('gbrain that was there at setup and is removed before the first skill is noticed', () => {
    const f = fresh();
    addGbrain(f);
    setup(f);
    expect(skill(f)).toContain(HELP);
    rmSync(join(f.commands, 'gbrain'));
    start(f);
    settled(f, 'no-cli');
    expect(skill(f)).not.toContain(HELP);
  }, 240_000);

  test('a running refresh is not started twice; a pid that outlived its refresh does not block the next one', () => {
    const f = fresh();
    setup(f);
    addGbrain(f);
    const mark = state(f, '.gbrain-refresh');
    const running = `${process.pid}\n${join(f.commands, 'gbrain')}|${join(f.home, '.gbrain/config.json')}\n`;
    put(mark, running);
    start(f);
    expect(readFileSync(mark, 'utf8')).toBe(running);
    const old = Date.now() / 1000 - 11 * 60;
    utimesSync(mark, old, old);
    start(f);
    settled(f);
    expect(skill(f)).toContain(HELP);
  }, 240_000);

  test('an install ./setup linked to a checkout elsewhere works the same; a bin/dev-setup worktree is left alone', () => {
    const f = makeFixture();
    const checkout = makeSource(f, join(f.home, 'gstack'));
    const r = runSetup(f, join(checkout, 'setup'), ['--host', 'claude', '--no-prefix']);
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    addGbrain(f);
    mkdirSync(join(checkout, '.claude/skills'), { recursive: true });
    symlinkSync(checkout, join(checkout, '.claude/skills/gstack'));
    start(f);
    expect(existsSync(state(f, '.gbrain-refresh'))).toBe(false);
    rmSync(join(checkout, '.claude/skills/gstack'));
    start(f);
    settled(f);
    expect(skill(f)).toContain(HELP);
    rmSync(join(f.commands, 'gbrain'));
    start(f);
    settled(f, 'no-cli');
    expect(skill(f)).not.toContain(HELP);
  }, 240_000);

  test('an unattended or lab session changes nothing', () => {
    const f = fresh();
    setup(f);
    addGbrain(f);
    start(f, { GSTACK_LAB_ACTIVE: 'demo' });
    bin(f, 'gstack-skill-end', ['--skill', 'plan-eng-review', '--outcome', 'success'], { GSTACK_SESSION_KIND: 'unattended' });
    // gstack-timing-ok: gives a wrongly started background refresh time to show; a slow machine can only pass
    Bun.sleepSync(500);
    expect(existsSync(state(f, '.gbrain-refresh'))).toBe(false);
  }, 240_000);
});
