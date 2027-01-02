/**
 * Keeps a test's spawns off the user's real gstack state (GST-1659). The
 * state root comes from a chain (lib/state-root.ts, docs/state-root.md):
 * GSTACK_STATE_ROOT, GSTACK_HOME, GSTACK_STATE_DIR, CLAUDE_PLUGIN_DATA when
 * CLAUDE_PLUGIN_ROOT names gstack, then $HOME/.gstack. test-setup.ts strips
 * two of them, but only when Bun loads this repository's bunfig.toml; a run
 * from another directory or with --config=/dev/null keeps them all. A file that
 * calls guardStateRoots() runs with every link of the chain exported to a
 * sentinel and fails on any write that reaches one;
 * test/state-root-isolation.test.ts shows that it does.
 */
import { afterAll, expect } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { STATE_ROOT_VARS } from '../../lib/state-root';
import { tree } from './install-fixture';

/** Every variable the state-root chain reads, CLAUDE_PLUGIN_DATA's gate included. */
export const STATE_CHAIN_VARS = [...STATE_ROOT_VARS, 'CLAUDE_PLUGIN_DATA', 'CLAUDE_PLUGIN_ROOT'] as const;

/** process.env without the chain and with HOME (USERPROFILE on Windows) at `home`: a spawn on it resolves its state root to home/.gstack. */
export function isolatedEnv(home: string): Record<string, string> {
  const env = { ...process.env, HOME: home, USERPROFILE: home } as Record<string, string>;
  for (const name of STATE_CHAIN_VARS) delete env[name];
  return env;
}

const SENTINELS: Record<string, string> = { GSTACK_STATE_ROOT: 'state-root', GSTACK_HOME: 'gstack-home', GSTACK_STATE_DIR: 'state-dir', CLAUDE_PLUGIN_DATA: 'plugin-data', HOME: 'home' };

const flatten = (node: unknown, prefix = ''): Record<string, string> =>
  node !== null && typeof node === 'object' && !('link' in node)
    ? Object.assign({}, ...Object.entries(node).map(([name, child]) => flatten(child, prefix + name + '/')))
    : { [prefix.slice(0, -1)]: JSON.stringify(node) };

/**
 * Export the whole state-root chain and HOME to sentinel directories for this test file, and fail the file when one of them changed.
 * Call it once at the top of the file, before anything there reads process.env.
 */
export function guardStateRoots(): void {
  if (process.platform === 'win32') return;
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-sentinel-')));
  const env: Record<string, string> = { CLAUDE_PLUGIN_ROOT: '/plugins/gstack', USERPROFILE: path.join(base, 'home') };
  for (const [name, dir] of Object.entries(SENTINELS)) {
    env[name] = path.join(base, dir);
    const config = path.join(base, dir, name === 'HOME' ? '.gstack' : '', 'config.yaml');
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, 'telemetry: off\n');
  }
  const inherited = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  Object.assign(process.env, env);
  const before = flatten(tree(base));
  afterAll(() => {
    for (const [name, value] of Object.entries(inherited)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    const after = flatten(tree(base));
    fs.rmSync(base, { recursive: true, force: true });
    const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(k => before[k] !== after[k]).sort();
    expect(changed, 'a test here wrote to a state root or HOME it inherited from the shell').toEqual([]);
  });
}
