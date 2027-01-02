/**
 * `browse tab 3x` picked tab 3, and `closetab` or `--tab-id` with something that
 * is no tab number acted on whichever tab was active. Two real tabs, real CLI.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const CLI = path.resolve(import.meta.dir, '../src/cli.ts');
let root = '';
const browse = (args: string[], env: Record<string, string> = {}) => {
  const r = spawnSync('bun', ['run', CLI, ...args], { encoding: 'utf8', timeout: 60_000, env: {
    ...process.env, GSTACK_HOME: path.join(root, 'home'), BROWSE_STATE_FILE: path.join(root, 'browse.json'),
    BROWSE_PARENT_PID: '0', BROWSE_SESSION: 'off', BROWSE_TAB: '', ...env,
  } });
  return { status: r.status, out: r.stdout + r.stderr };
};
/** Tab numbers as `browse tabs` prints them, the active one marked. */
const tabs = () => browse(['tabs']).out.match(/^(?:→ | {2})\[\d+\]/gm);

beforeAll(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-tab-ids-')); });
afterAll(() => { browse(['stop']); fs.rmSync(root, { recursive: true, force: true }); });

test('something that is no tab number selects and closes nothing', () => {
  browse(['goto', 'about:blank']);
  browse(['newtab']);
  expect(tabs()).toEqual(['  [1]', '→ [2]']);

  const ran: string[] = [];
  const refused = (args: string[], env?: Record<string, string>) => { if (browse(args, env).status === 0) ran.push([...args, JSON.stringify(env ?? {})].join(' ')); };
  for (const command of ['tab', 'closetab']) for (const ids of [['1x'], ['1.5'], ['0'], [''], ['1', '2']]) refused([command, ...ids]);
  refused(['tab']);
  for (const id of ['1x', 'abc', '0']) {
    refused(['closetab', '--tab-id', id]);
    refused(['closetab'], { BROWSE_TAB: id });
  }
  refused(['closetab', '--tab-id']);
  expect(ran).toEqual([]);
  expect(tabs()).toEqual(['  [1]', '→ [2]']);

  // The extension's own tab switch adds --no-focus.
  expect(browse(['tab', '1', '--no-focus']).out).toContain('Switched to tab 1');
  expect(tabs()).toEqual(['→ [1]', '  [2]']);
  expect(browse(['closetab', '--tab-id', '2']).status).toBe(0);
  expect(tabs()).toEqual(['→ [1]']);
}, 90_000);
