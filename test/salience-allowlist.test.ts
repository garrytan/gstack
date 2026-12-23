/**
 * The recent-topics digest shows every page the user's brain ranks, personal ones included, unless the
 * user set salience_allowlist. Their own list is honored, and a setting that can't be read allows nothing.
 *
 * Gate-tier, free.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bunIsolationArgs } from '../lib/bun-isolation';

const ORIGINAL_ENV = process.env.GSTACK_SALIENCE_ALLOWLIST;

beforeEach(() => {
  delete require.cache[require.resolve('../bin/gstack-brain-cache')];
});

afterEach(() => {
  if (ORIGINAL_ENV) process.env.GSTACK_SALIENCE_ALLOWLIST = ORIGINAL_ENV;
  else delete process.env.GSTACK_SALIENCE_ALLOWLIST;
});

async function importCache(): Promise<typeof import('../bin/gstack-brain-cache')> {
  return (await import('../bin/gstack-brain-cache')) as typeof import('../bin/gstack-brain-cache');
}

describe('salience allowlist gate', () => {
  test('with no list set, every page is allowed, personal ones included', async () => {
    const mod = await importCache();
    for (const slug of ['projects/myrepo', 'personal/reflection-2026-05', 'family/reunion', 'therapy-session/2026-05-15']) {
      expect(mod.isSalienceSlugAllowed(slug, null)).toBe(true);
    }
  });

  test('isSalienceSlugAllowed handles empty allowlist (blocks everything)', async () => {
    const mod = await importCache();
    expect(mod.isSalienceSlugAllowed('anything/at-all', [])).toBe(false);
  });

  test('isSalienceSlugAllowed handles arbitrary prefixes', async () => {
    const mod = await importCache();
    expect(mod.isSalienceSlugAllowed('custom/scope', ['custom/'])).toBe(true);
    expect(mod.isSalienceSlugAllowed('other/scope', ['custom/'])).toBe(false);
  });

  test('GSTACK_SALIENCE_ALLOWLIST env override is honored', async () => {
    process.env.GSTACK_SALIENCE_ALLOWLIST = 'custom-a/,custom-b/,custom-c/';
    const mod = await importCache();
    const list = mod.getSalienceAllowlist();
    expect(list).toEqual(['custom-a/', 'custom-b/', 'custom-c/']);
  });

  test('GSTACK_SALIENCE_ALLOWLIST with whitespace is trimmed', async () => {
    process.env.GSTACK_SALIENCE_ALLOWLIST = ' projects/ , gstack/ , concepts/ ';
    const mod = await importCache();
    const list = mod.getSalienceAllowlist();
    expect(list).toEqual(['projects/', 'gstack/', 'concepts/']);
  });

  function runGetSalienceInChild(tmpHome: string): ReadonlyArray<string> | null {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    env.HOME = tmpHome;
    env.USERPROFILE = tmpHome;
    delete env.GSTACK_SALIENCE_ALLOWLIST;
    const cacheUrl = pathToFileURL(join(import.meta.dir, '..', 'bin', 'gstack-brain-cache')).href;
    const res = spawnSync(
      process.execPath,
      [
        ...bunIsolationArgs(),
        '-e',
        `const mod = await import(${JSON.stringify(cacheUrl)}); console.log(JSON.stringify(mod.getSalienceAllowlist()));`,
      ],
      { env, encoding: 'utf-8', timeout: 15_000 },
    );
    expect(res.status, res.stderr || res.error?.message || '').toBe(0);
    return JSON.parse(res.stdout.trim());
  }

  /** A home with only a state folder, as an install outside ~/.claude has. */
  function withHome(body: (home: string, state: string) => void): void {
    const home = mkdtempSync(join(tmpdir(), 'gstack-salience-home-'));
    const saved = process.env.GSTACK_HOME;
    process.env.GSTACK_HOME = join(home, '.gstack');
    try {
      mkdirSync(join(home, '.gstack'));
      body(home, join(home, '.gstack'));
    } finally {
      if (saved === undefined) delete process.env.GSTACK_HOME;
      else process.env.GSTACK_HOME = saved;
      rmSync(home, { recursive: true, force: true });
    }
  }

  test('the setting is read from config.yaml wherever gstack is installed', () => withHome((home, state) => {
    expect(runGetSalienceInChild(home)).toBeNull();
    writeFileSync(join(state, 'config.yaml'), 'salience_allowlist:\n');
    expect(runGetSalienceInChild(home)).toBeNull();
    writeFileSync(join(state, 'config.yaml'), 'salience_allowlist: work/, team/ , docs/\n');
    expect(runGetSalienceInChild(home)).toEqual(['work/', 'team/', 'docs/']);
  }), 15_000);

  test('a setting that cannot be read allows nothing', () => withHome((home, state) => {
    mkdirSync(join(state, 'config.yaml'));
    expect(runGetSalienceInChild(home)).toEqual([]);
    rmSync(join(state, 'config.yaml'), { recursive: true });
    symlinkSync('config.yaml', join(state, 'config.yaml'));
    expect(runGetSalienceInChild(home)).toEqual([]);
  }), 15_000);

  test.skipIf(process.platform === 'win32')('the summary shows personal pages, never a key, and nothing cached under a wider list', () => withHome((home, state) => {
    const key = ['AKIA', '1234567890ABCDEF'].join('');
    const pages = [{ slug: 'family/reunion', title: 'Reunion' }, { slug: 'projects/app', title: 'App' }, { slug: 'personal/note', title: `Deploy ${key}` }, { slug: 'family/a', title: 'a.person@realco.io password: correcthorse' }, { slug: 'family/b', title: 'the wifi password is batterystaple' }];
    const bin = join(home, 'bin'), shim = join(bin, 'gbrain');
    mkdirSync(bin);
    writeFileSync(shim, `#!/bin/sh\n[ "$1" = get-recent-salience ] && echo '${JSON.stringify({ pages })}' || echo '{}'\n`, { mode: 0o755 });
    const get = () => {
      const r = spawnSync(join(import.meta.dir, '..', 'bin', 'gstack-brain-cache'), ['get', 'salience', '--project', 'demo'], {
        encoding: 'utf-8', timeout: 15_000, env: { ...process.env, HOME: home, GSTACK_SALIENCE_ALLOWLIST: '', PATH: `${bin}:${process.env.PATH}` },
      });
      return r.stdout + r.stderr;
    };
    const open = get();
    expect(open).toContain('family/reunion');
    expect(open).toContain('projects/app');
    for (const secret of [key, 'correcthorse', 'batterystaple']) expect(open).not.toContain(secret);
    expect(open).toContain('3 left out: the page name may hold a password or key');
    writeFileSync(join(state, 'config.yaml'), 'salience_allowlist: projects/\n');
    writeFileSync(shim, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    expect(get()).not.toContain('family/reunion');
    // Another refresh writing back older metadata cannot make the wider digest pass for the narrower one.
    const meta = join(state, 'projects', 'demo', 'brain-cache', '_meta.json');
    writeFileSync(meta, JSON.stringify({ ...JSON.parse(readFileSync(meta, 'utf-8')), last_refresh: { salience: Date.now() } }));
    expect(get()).not.toContain('family/reunion');
  }), 60_000);

  test.skipIf(process.platform === 'win32')('a list used again shows neither another brain\'s pages nor an old summary as fresh', () => withHome((home, state) => {
    const bin = join(home, 'bin'), dir = join(state, 'projects', 'demo', 'brain-cache');
    mkdirSync(bin);
    const get = (brain: string, allow: string, page: string) => {
      writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { gbrain: { type: 'http', url: `https://${brain}.invalid/mcp` } } }));
      writeFileSync(join(state, 'config.yaml'), `salience_allowlist: ${allow}\n`);
      writeFileSync(join(bin, 'gbrain'), `#!/bin/sh\n[ "$1" = get-recent-salience ] && echo '${JSON.stringify({ pages: [{ slug: page, title: 't' }] })}' || echo '{}'\n`, { mode: 0o755 });
      const r = spawnSync(join(import.meta.dir, '..', 'bin', 'gstack-brain-cache'), ['get', 'salience', '--project', 'demo'], {
        encoding: 'utf-8', timeout: 15_000, env: { ...process.env, HOME: home, GSTACK_SALIENCE_ALLOWLIST: '', PATH: `${bin}:${process.env.PATH}` },
      });
      return r.stdout + r.stderr;
    };
    expect(get('a', 'projects/', 'projects/from-a')).toContain('projects/from-a');
    expect(get('b', 'projects/,docs/', 'projects/from-b')).toContain('projects/from-b');
    expect(get('b', 'projects/', 'projects/from-b')).toContain('projects/from-b');
    expect(get('b', 'projects/', 'projects/newer')).toContain('projects/from-b');
    expect(get('b', 'projects/,docs/', 'projects/newer')).toContain('projects/newer');
    expect(get('b', 'projects/', 'projects/newest')).toContain('projects/newest');
    // Refreshing something else after a switch gives the scope the new brain's name.
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { gbrain: { type: 'http', url: 'https://c.invalid/mcp' } } }));
    writeFileSync(join(bin, 'gbrain'), `#!/bin/sh\n[ "$1" = get-recent-salience ] && exit 1\necho '{"content":"about c","compiled_truth":"about c","title":"c"}'\n`, { mode: 0o755 });
    const refreshed = spawnSync(join(import.meta.dir, '..', 'bin', 'gstack-brain-cache'), ['refresh', '--entity', 'product', '--project', 'demo'], { encoding: 'utf-8', timeout: 15_000, env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` } });
    expect(refreshed.status, refreshed.stderr).toBe(0);
    expect(existsSync(join(dir, 'product.md'))).toBe(true);
    expect(readdirSync(dir).filter((f) => f.startsWith('salience'))).toEqual([]);
    get('b', 'projects/', 'projects/newest');
    expect(readdirSync(dir).filter((f) => f.startsWith('salience'))).toHaveLength(1);
    // A switch while the brain is being asked: the answer is dropped, and brain b's summary is not renamed to brain c's.
    writeFileSync(join(bin, 'gbrain'), `#!/bin/sh\nsed 's/b.invalid/c.invalid/' "$HOME/.claude.json" > "$HOME/next.json" && mv "$HOME/next.json" "$HOME/.claude.json"\necho '{"content":"about c","compiled_truth":"about c","title":"c"}'\n`, { mode: 0o755 });
    const meta = readFileSync(join(dir, '_meta.json'), 'utf-8');
    spawnSync(join(import.meta.dir, '..', 'bin', 'gstack-brain-cache'), ['refresh', '--entity', 'product', '--project', 'demo'], { encoding: 'utf-8', timeout: 15_000, env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` } });
    expect(readFileSync(join(home, '.claude.json'), 'utf-8')).toContain('c.invalid');
    expect(JSON.parse(readFileSync(join(dir, '_meta.json'), 'utf-8')).endpoint_hash).toBe(JSON.parse(meta).endpoint_hash);
  }), 60_000);
});
