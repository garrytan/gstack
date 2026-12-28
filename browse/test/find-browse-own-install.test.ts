import { expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { bunIsolationArgs } from '../../lib/bun-isolation';
import { spawnSync } from '../../lib/spawn-sync';

test.skipIf(process.platform === 'win32')('an install for all projects counts for every host, built or not; one for a single project does not', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'find-browse-own-'));
  try {
    const repo = join(tmp, 'repo');
    const local = join(repo, '.claude/skills/gstack/browse/dist/browse');
    mkdirSync(dirname(local), { recursive: true });
    writeFileSync(local, '#!/bin/sh\n', { mode: 0o755 });
    expect(spawnSync('git', ['init', '-q'], { cwd: repo, timeout: 10_000 }).status).toBe(0);
    const shim = join(tmp, 'shim/bin/find-browse');
    mkdirSync(dirname(shim), { recursive: true });
    copyFileSync(join(import.meta.dir, '../bin/find-browse'), shim);
    mkdirSync(join(tmp, 'bin'));
    copyFileSync(join(import.meta.dir, '../../bin/gstack-state-root.sh'), join(tmp, 'bin/gstack-state-root.sh'));
    mkdirSync(join(tmp, 'unbuilt/.claude/skills/gstack'), { recursive: true });
    for (const [home, scope] of [['host', 'global'], ['project', 'project']] as const) {
      mkdirSync(join(tmp, home, '.gstack'), { recursive: true });
      writeFileSync(join(tmp, home, '.gstack/installs.tsv'), `cursor\t${scope}\t-\t/x\t/x\t/x\t1\t-\t-\t-\n`);
    }
    const finder = [process.execPath, ...bunIsolationArgs(), join(import.meta.dir, '../src/find-browse.ts')];
    for (const cmd of [finder, ['bash', shim]]) for (const [home, found] of [['unbuilt', false], ['host', false], ['project', true]] as const) {
      const r = spawnSync(cmd[0]!, cmd.slice(1), { cwd: repo, encoding: 'utf8', timeout: 20_000, env: { PATH: process.env.PATH, HOME: join(tmp, home) } });
      expect(r.status, `${cmd[0]} ${home}: ${r.stderr}`).toBe(found ? 0 : 1);
      if (found) expect(realpathSync(r.stdout.trim())).toBe(realpathSync(local));
      else expect(r.stdout).toBe('');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
