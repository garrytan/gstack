import { afterEach, beforeEach, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';

const ROOT = path.resolve(import.meta.dir, '..');
const NAME = 'v1.115.2.0.sh';
let base: string;
let install: string;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-v1.115.2-'));
  install = path.join(base, 'gstack dir');
  fs.mkdirSync(path.join(install, 'gstack-upgrade', 'migrations'), { recursive: true });
  fs.mkdirSync(path.join(install, 'bin'));
  fs.copyFileSync(path.join(ROOT, 'gstack-upgrade', 'migrations', NAME), path.join(install, 'gstack-upgrade', 'migrations', NAME));
  for (const f of ['gstack-paths', 'gstack-state-root.sh']) fs.copyFileSync(path.join(ROOT, 'bin', f), path.join(install, 'bin', f));
  fs.chmodSync(path.join(install, 'bin', 'gstack-paths'), 0o755);
  fs.writeFileSync(path.join(install, 'package.json'), '{"dependencies":{"sharp":"1"}}');
  for (const m of ['onnxruntime-node', 'onnxruntime-web', 'onnxruntime-common', '@huggingface/transformers', 'sharp']) addModule(m);
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

function addModule(name: string) {
  fs.mkdirSync(path.join(install, 'node_modules', name), { recursive: true });
  fs.writeFileSync(path.join(install, 'node_modules', name, 'package.json'), '{}');
}

function run(env: Record<string, string> = {}) {
  const r = spawnSync('bash', [path.join(install, 'gstack-upgrade', 'migrations', NAME)], {
    cwd: base, encoding: 'utf8', timeout: 30_000,
    env: { PATH: process.env.PATH!, HOME: base, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(base, 'none'), ...env },
  });
  expect([r.status, r.stderr]).toEqual([0, '']);
  return ['onnxruntime-node', 'onnxruntime-web', 'onnxruntime-common', '@huggingface/transformers'].filter((m) => fs.existsSync(path.join(install, 'node_modules', m)));
}

test('removes the speech packages, leaves the others, and does nothing the second time', () => {
  expect(run()).toEqual([]);
  expect(fs.existsSync(path.join(install, 'node_modules', 'sharp', 'package.json'))).toBe(true);
  expect(run()).toEqual([]);
});

test('keeps them for someone who downloaded a speech model', () => {
  fs.mkdirSync(path.join(base, '.gstack', 'voice-preview', 'models', 'whisper'), { recursive: true });
  expect(run()).toHaveLength(4);
});

test('keeps them in a contributor checkout', () => {
  expect(run({ GSTACK_CONTRIBUTOR: '1' })).toHaveLength(4);
});

test.skipIf(process.platform === 'win32')('never deletes through a linked node_modules', () => {
  const elsewhere = path.join(base, 'elsewhere');
  fs.renameSync(path.join(install, 'node_modules'), elsewhere);
  fs.symlinkSync(elsewhere, path.join(install, 'node_modules'));
  expect(run()).toHaveLength(4);
});
