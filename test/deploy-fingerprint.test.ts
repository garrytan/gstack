/**
 * bin/gstack-deploy-fingerprint: /land-and-deploy asks again only when the confirmed deploy setup changed.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

const BIN = path.resolve(import.meta.dir, '..', 'bin');
let root: string, repo: string, env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-fingerprint-')));
  repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.github/workflows'), { recursive: true });
  spawnSync('git', ['init', '-q', repo], { timeout: 10_000 });
  fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '# App\n\n## Deploy Configuration\n- Platform: fly\n\n## Notes\nhello\n');
  fs.writeFileSync(path.join(repo, '.github/workflows/deploy.yml'), 'name: deploy\n');
  const state = path.join(root, 'state');
  fs.mkdirSync(state);
  env = { ...process.env, HOME: root, GSTACK_STATE_ROOT: state, GSTACK_HOME: state };
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const bash = (script: string) => spawnSync('bash', ['-c', script], { cwd: repo, env, encoding: 'utf8', timeout: 30_000 });
const run = (...args: string[]) => {
  const r = spawnSync('bash', [path.join(BIN, 'gstack-deploy-fingerprint'), ...args], { cwd: repo, env, encoding: 'utf8', timeout: 30_000 });
  return { status: r.status, out: r.stdout.trim() };
};
const check = () => run('check').out;
const saved = () => bash(`echo "$('${BIN}/gstack-paths' --get GSTACK_STATE_ROOT)/projects/$('${BIN}/gstack-slug' --get SLUG)/land-deploy-confirmed"`).stdout.trim();

test('asks the first time, then only when the deploy section or a deploy workflow changes', () => {
  expect(check()).toBe('FIRST_RUN');
  expect(run('save')).toEqual({ status: 0, out: `SAVED: ${saved()}` });
  expect(check()).toBe('CONFIRMED');

  fs.appendFileSync(path.join(repo, 'CLAUDE.md'), 'an unrelated note\n');
  fs.writeFileSync(path.join(repo, '.github/workflows/test.yml'), 'name: test\n');
  expect(check()).toBe('CONFIRMED');

  fs.appendFileSync(path.join(repo, '.github/workflows/deploy.yml'), 'on: push\n');
  expect(check()).toBe('CONFIG_CHANGED');
  run('save');
  expect(check()).toBe('CONFIRMED');

  const claude = path.join(repo, 'CLAUDE.md');
  fs.writeFileSync(claude, fs.readFileSync(claude, 'utf8').replace('fly', 'render'));
  expect(check()).toBe('CONFIG_CHANGED');
});

test('a confirmation saved by the shell steps this command replaced still counts', () => {
  // Those steps, as they were in first-run-validation.md. Users have these files on disk.
  const old = bash(`mkdir -p "$(dirname '${saved()}')"
CURRENT_HASH=$(sed -n '/## Deploy Configuration/,/^## /p' CLAUDE.md 2>/dev/null | shasum -a 256 | cut -d' ' -f1)
WORKFLOW_HASH=$(find .github/workflows -maxdepth 1 \\( -name '*deploy*' -o -name '*cd*' \\) 2>/dev/null | xargs cat 2>/dev/null | shasum -a 256 | cut -d' ' -f1)
echo "\${CURRENT_HASH}-\${WORKFLOW_HASH}" > '${saved()}'`);
  expect(old.status, old.stderr).toBe(0);
  expect(check()).toBe('CONFIRMED');
});

test('a bad argument is a usage error and saves nothing', () => {
  for (const args of [[], ['save', 'now'], ['confirm']]) expect(run(...args).status).toBe(2);
  expect(check()).toBe('FIRST_RUN');
});
