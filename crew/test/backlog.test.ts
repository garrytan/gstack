/**
 * gstack-crew backlog: caps hold, two tickets on the same files never run together, nothing starts twice after a stop
 * or a lost answer, and only a check that really ran on the base branch counts. Real git, no model.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runScriptSync } from '../../lib/script-invocation';
import { planBacklog, readBoard, type Started } from '../lib/backlog';
import { mutateCrewState, readCrewState } from '../lib/crew-local-state';
import { assertNoPlannedConflicts } from '../lib/crew-local-worktree';

const CREW_BIN = path.join(import.meta.dir, '..', 'bin', 'gstack-crew');
const t = (id: string, more: Record<string, unknown> = {}) => ({ id, after: [], files: [`${id}/**`], needs: [], usd: 2, check: `test -f ${id}/done`, ...more });
const LINUX = { id: 'linux', has: ['web'], slots: 2 }, MAC = { id: 'mac', has: ['web', 'ios'], slots: 1 };
const board = (tickets: unknown[], more: Record<string, unknown> = {}) => ({ usd: 20, machines: [LINUX, MAC], tickets, ...more });
const plan = (raw: unknown, started: Started = {}, proven: string[] = []) => planBacklog(readBoard(raw), started, (x) => (proven.includes(x.id) ? null : 'not checked'));
const ids = (p: ReturnType<typeof plan>) => p.ready.map((r) => `${r.id}@${r.on}`);
const on = (machine: string, usd = 2, done?: number) => ({ on: machine, usd, at: '2026-01-01', ...(done === undefined ? {} : { done: { usd: done, at: '2026-01-01' } }) });

let top: string, repo: string, file: string, env: Record<string, string>;
const git = (...args: string[]) => {
  const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', env });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
const backlog = (...args: string[]) => runScriptSync(CREW_BIN, ['backlog', '--board', file, '--repo', repo, '--state-dir', path.join(top, 'state'), ...args], { encoding: 'utf8', env, timeout: 60_000 });
const write = (raw: unknown) => fs.writeFileSync(file, JSON.stringify(raw));
function commit(name: string, text = ''): string {
  fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
  fs.writeFileSync(path.join(repo, name), text);
  git('add', '-A');
  git('commit', '-qm', name);
  return git('rev-parse', 'HEAD');
}

beforeEach(() => {
  top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'backlog-')));
  repo = path.join(top, 'repo');
  file = path.join(top, 'plan', 'board.json');
  fs.mkdirSync(repo);
  fs.mkdirSync(path.dirname(file));
  env = { ...(process.env as Record<string, string>), HOME: top, GSTACK_HOME: path.join(top, 'gstack'), GIT_CONFIG_GLOBAL: path.join(top, 'gitconfig') };
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL!, '[user]\n\tname = Sam\n\temail = sam@example.com\n[init]\n\tdefaultBranch = main\n');
  git('init', '-q');
  commit('README.md');
});
afterEach(() => fs.rmSync(top, { recursive: true, force: true }));

test('search and help run side by side; the iOS ticket starts when search is checked, while help still runs', () => {
  const raw = board([t('search', { needs: ['web'] }), t('help', { needs: ['web'] }), t('phone', { after: ['search'], needs: ['ios'] })]);
  expect(ids(plan(raw))).toEqual(['search@linux', 'help@linux']);
  const running = { search: on('linux', 2, 1), help: on('linux') };
  expect(ids(plan(raw, running))).toEqual([]);
  expect(ids(plan(raw, running, ['search']))).toEqual(['phone@mac']);
});

test('the caps of everything started and proposed stay within the amount, and a real cost replaces its cap', () => {
  const raw = board([t('a'), t('b'), t('c')], { usd: 4.5 });
  expect(ids(plan(raw))).toEqual(['a@linux', 'b@linux']);
  expect(ids(plan(raw, { a: on('linux', 2, 1.9), b: on('linux') }))).toEqual([]);
  expect(ids(plan(raw, { a: on('linux', 2, 0.5), b: on('linux') }))).toEqual(['c@linux']);
  expect(ids(plan(raw, { a: on('linux', 2, 4.6) }))).toEqual([]);
  expect(ids(plan(board([t('a'), t('b')], { usd: 0 })))).toEqual([]);
});

test('no machine gets more workers than it has room for, or one it cannot run', () => {
  expect(ids(plan(board([t('a'), t('b'), t('c'), t('d')])))).toEqual(['a@linux', 'b@linux', 'c@mac']);
  expect(ids(plan(board([t('a', { needs: ['ios'] }), t('b', { needs: ['ios'] })])))).toEqual(['a@mac']);
});

test('two tickets on the same files never run together, and a finished worker keeps them until its change is checked', () => {
  const raw = board([t('api', { files: ['src/**'] }), t('fix', { files: ['src/a.ts'] }), t('other')]);
  expect(ids(plan(raw))).toEqual(['api@linux', 'other@linux']);
  expect(ids(plan(raw, { api: on('linux'), other: on('linux') }))).toEqual([]);
  expect(ids(plan(raw, { api: on('linux', 2, 1), other: on('linux') }))).toEqual([]);
  expect(ids(plan(raw, { api: on('linux', 2, 1), other: on('linux') }, ['api']))).toEqual(['fix@linux']);
});

test('a mistake on the board starts nothing at all', () => {
  const bad = [
    [t('x'), t('x')], [t('x', { after: ['gone'] })], [t('x', { after: ['y'] }), t('y', { after: ['x'] })],
    [t('x', { usd: -1 })], [t('x', { usd: 0 })], [t('x', { files: [] })], [t('x', { files: ['../other'] })], [t('x', { files: ['/etc'] })],
    [t('x', { check: ' ' })], [t('x', { aftr: ['y'] })], [t('x', { state: 'verified' })],
  ];
  for (const tickets of bad) expect(() => plan(board([t('fine'), ...tickets])), JSON.stringify(tickets)).toThrow();
  expect(() => plan(board([t('b')]), { a: on('linux') })).toThrow('must stay on the board');
});

test('a ticket is taken once: after a stop, a restart or a lost answer the second start is refused', () => {
  write(board([t('a'), t('b')]));
  expect(backlog('--take', 'a').stdout).toContain('TAKEN a on linux, cap $2');
  const again = backlog('--take', 'a');
  expect(again.status).toBe(2);
  expect(again.stderr).toContain('Look for the worker named a');
  expect(backlog().stdout).not.toContain('start now: a');
  expect(backlog('--give-back', 'a').status).toBe(0);
  expect(backlog('--take', 'a').status).toBe(0);
  expect(backlog('--done', 'a', '--cost', '0.4').stdout).toContain('$19.6 left');
  expect(backlog('--give-back', 'a').stderr).toContain("can't be given back");
  expect(backlog('--take', 'a').status).toBe(2);
}, 60_000);

test('of several starts at the same moment only one gets the ticket', async () => {
  write(board([t('a')]));
  const runs = Array.from({ length: 4 }, () => Bun.spawn([process.execPath, CREW_BIN, 'backlog', '--board', file, '--repo', repo, '--state-dir', path.join(top, 'state'), '--take', 'a'], { env, stdout: 'ignore', stderr: 'ignore' }).exited);
  expect((await Promise.all(runs)).filter((code) => code === 0)).toHaveLength(1);
}, 60_000);

test('a ticket counts as done only after its check has passed on the base branch', () => {
  write(board([t('a'), t('b', { after: ['a'] })]));
  const readme = git('rev-parse', 'HEAD');
  backlog('--take', 'a');
  git('checkout', '-qb', 'work');
  const unmerged = commit('a/done');
  expect(backlog('--check', 'a', '--merged', unmerged).stderr).toContain("isn't on main");
  expect(backlog('--check', 'a', '--merged', readme).stderr).toContain("changes none of a's files");
  git('checkout', '-q', 'main');
  const half = commit('a/hälfte');
  expect(backlog('--check', 'a', '--merged', half).status).toBe(1);
  expect(backlog('--take', 'b').stderr).toContain('its check failed on main');
  const whole = commit('a/done');
  expect(backlog('--check', 'a', '--merged', whole).stdout).toContain(`CHECKED a on main at ${whole}`);
  expect(backlog().stdout).toContain('start now: b');
  expect(git('worktree', 'list').split('\n')).toHaveLength(1);

  write(board([t('a', { check: 'true' }), t('b', { after: ['a'] })]));
  expect(backlog('--take', 'b').stderr).toContain('its check has changed');
  write(board([t('a'), t('b', { after: ['a'] })]));
  commit('elsewhere');
  expect(backlog().stdout).toContain('start now: b');
  git('rm', '-q', 'a/done');
  git('commit', '-qm', 'take it back');
  expect(backlog('--take', 'b').stderr).toContain('its files changed on main since');
}, 60_000);

test('once a ticket is checked, its finished worker no longer keeps a new one off the same files', () => {
  write(board([t('search'), t('mark', { after: ['search'], files: ['search/**'] })]));
  const state = path.join(top, 'state');
  const starts = () => assertNoPlannedConflicts(repo, 'main', ['search/**'], readCrewState(state, repo, 'main').lanes);
  backlog('--take', 'search');
  git('branch', 'crew-local/search');
  mutateCrewState(state, repo, 'main', (s) => {
    s.lanes.search = { id: 'search', harness: 'codex', status: 'completed', branch: 'crew-local/search', worktree: path.join(top, 'gone'), planned: ['search/**'], spend_cap_usd: 2, spent_usd: 1, attempts: 1, created_at: '2026-01-01', updated_at: '2026-01-01' } as never;
  });
  expect(starts).toThrow(/overlaps lane search/);
  expect(backlog('--check', 'search', '--merged', commit('search/done')).stdout).toContain('CHECKED search');
  expect(backlog('--take', 'mark').stdout).toContain('TAKEN mark');
  expect(starts).not.toThrow();
}, 60_000);

test('with a remote, only what is on its base branch counts', () => {
  const far = path.join(top, 'far.git');
  git('init', '-q', '--bare', far);
  git('remote', 'add', 'origin', far);
  git('push', '-q', 'origin', 'main');
  write(board([t('a')]));
  const here = commit('a/done');
  expect(backlog('--check', 'a', '--merged', here).stderr).toContain("isn't on origin/main");
  git('push', '-q', 'origin', 'main');
  expect(backlog('--check', 'a', '--merged', here).status).toBe(0);
}, 60_000);

test('a worker that gstack-crew runs here counts, also when nobody took its ticket', () => {
  const lane = (status: string) => ({ a: { id: 'a', status, spend_cap_usd: 3, spent_usd: 1, created_at: '2026-01-01' } }) as never;
  const b = readBoard(board([t('a'), t('c')], { usd: 4, machines: [{ id: 'here', has: [], slots: 1 }] }));
  expect(planBacklog(b, {}, () => 'not checked', lane('running')).ready).toEqual([]);
  expect(planBacklog(b, {}, () => 'not checked', lane('completed')).ready.map((r) => r.id)).toEqual(['c']);
});

test('the example in the instructions is a board that works', () => {
  const page = runScriptSync(CREW_BIN, ['backlog'], { encoding: 'utf8', env, cwd: top }).stdout;
  expect(ids(plan(JSON.parse(/```json\n([\s\S]+?)```/.exec(page)![1]!)))).toEqual(['search@linux', 'help@linux']);
}, 60_000);
