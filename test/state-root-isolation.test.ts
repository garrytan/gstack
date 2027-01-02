/**
 * State-root isolation guard (GST-1659). A test file that calls
 * guardStateRoots() (test/helpers/state-root-isolation.ts) must keep every
 * write under its own temp roots whatever the parent shell exported: it runs
 * with GSTACK_STATE_ROOT, GSTACK_HOME, GSTACK_STATE_DIR, a live
 * CLAUDE_PLUGIN_DATA and HOME each pointed at a sentinel directory, and fails
 * when one of them changed. Here planted files show that the guard catches the
 * original bug and passes a clean file.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { bunIsolationArgs } from '../lib/bun-isolation';

const ROOT = path.resolve(import.meta.dir, '..');
const CONFIG_BIN = path.join(ROOT, 'bin', 'gstack-config');
const bases: string[] = [];
afterEach(() => { for (const b of bases.splice(0)) fs.rmSync(b, { recursive: true, force: true }); });

/** Run a guarded file with one test that runs `gstack-config set` on the environment `env` evaluates to. */
function runPlanted(env: string) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-sentinel-planted-')));
  bases.push(dir);
  const planted = path.join(dir, 'planted.test.ts');
  fs.writeFileSync(planted, `import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { guardStateRoots, isolatedEnv } from ${JSON.stringify(path.join(ROOT, 'test', 'helpers', 'state-root-isolation'))};
guardStateRoots();
const HOME = ${JSON.stringify(path.join(dir, 'home'))};
test('sets a key', () => {
  expect(spawnSync(${JSON.stringify(CONFIG_BIN)}, ['set', 'update_channel', 'stable'], { env: ${env}, timeout: 30_000 }).status).toBe(0);
});
`);
  const r = spawnSync(process.execPath, [...bunIsolationArgs(), 'test', planted], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, output: r.stdout + r.stderr };
}

// Value: protects=a guarded file fails when a spawn inherits any state root or HOME and writes there; fails_when=the sentinel diff, the exported
//   chain or the file's exit code stops reporting the original bug (gstack-config set on the inherited environment, GST-1659); why_new=negative
//   control for guardStateRoots(); seam=planted test files; no_claim=files that don't call it, and writes outside the chain and HOME
describe.skipIf(process.platform === 'win32')('state-root isolation guard', () => {
  for (const [name, env, changed] of [
    ['GSTACK_STATE_ROOT', 'process.env', 'state-root/config.yaml'],
    ['GSTACK_HOME', '{ ...process.env, GSTACK_STATE_ROOT: undefined }', 'gstack-home/config.yaml'],
    ['GSTACK_STATE_DIR', '{ ...process.env, GSTACK_STATE_ROOT: undefined, GSTACK_HOME: undefined }', 'state-dir/config.yaml'],
    ['CLAUDE_PLUGIN_DATA', '{ ...process.env, GSTACK_STATE_ROOT: undefined, GSTACK_HOME: undefined, GSTACK_STATE_DIR: undefined }', 'plugin-data/config.yaml'],
    ['HOME', '{ PATH: process.env.PATH, HOME: process.env.HOME }', 'home/.gstack/config.yaml'],
  ]) {
    test(`a write through an inherited ${name} fails the file and is named`, () => {
      const r = runPlanted(env);
      expect(r.code, r.output).not.toBe(0);
      expect(r.output).toContain(changed);
    }, 60_000);
  }

  test('a file whose spawns use isolatedEnv passes', () => {
    const r = runPlanted('isolatedEnv(HOME)');
    expect(r.code, r.output).toBe(0);
  }, 60_000);
});
