/**
 * lib/brain-roundtrip.ts + bin/gstack-brain-roundtrip: the real round trip,
 * driven through an injected gbrain exec that answers with the outputs a
 * real gbrain 0.60 printed in the recorded end-to-end proof (sources list
 * JSON, page body, `Error [page_not_found]` lines, missing-binary shapes).
 *
 * Value: protects=the round trip locates the page in every registered source,
 * reads it back from the caller's directory the way the next session does,
 * and never writes; fails_when=the reader call gains --source, the lookups
 * inherit the repo pin, a gbrain error is read as "not stored", or a write
 * command is issued; why_new=the Save Results check reread from where it had
 * just written, so it always passed; seam=exec injection mirrors spawnGbrain
 *
 * Gate-tier, free: no real gbrain, no network. The two subprocess cases run
 * the bin with gbrain absent from PATH.
 */

import { describe, test, expect } from 'bun:test';
import { spawnSync } from 'child_process';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  roundTrip,
  formatVerdict,
  runRoundTripCli,
  type GbrainExec,
  type ExecResult,
} from '../lib/brain-roundtrip';

const ROOT = join(import.meta.dir, '..');
const USAGE_LINE = 'usage: gstack-brain-roundtrip (--slug <slug> | --recheck) [--repair] [--json]\n';
// The CLI records each check in the brain health log: keep it in a temp state root.
const CLI_ENV: NodeJS.ProcessEnv = { ...process.env, GSTACK_HOME: mkdtempSync(join(tmpdir(), 'brain-roundtrip-state-')) };
const BIN = join(ROOT, 'bin', 'gstack-brain-roundtrip');

const MEM = 'gstack-artifacts-e2euser';
const CODE = 'gstack-code-acme-app-281771c8';
const SLUG = 'ceo-plans/zorblaxput-billing-retries';
const REPO = '/sb/work/acme-app';
const OUTSIDE = '/sb/work/outside-dir';

// Shape of `gbrain sources list --json` from the proof run (paths shortened).
const SOURCES_LIST = JSON.stringify({
  sources: [
    { id: 'default', name: 'default', local_path: '/sb/home/.gbrain/content/b/default', federated: true, mirror_read_only: false, strategy: null, pull_strategy: 'rebase', page_count: 1, last_sync_at: null, archived: false },
    { id: MEM, name: MEM, local_path: '/sb/home/.gstack-brain-worktree', federated: true, mirror_read_only: false, strategy: null, pull_strategy: 'rebase', page_count: 0, last_sync_at: '2026-12-19T23:16:56.961Z', archived: false },
    { id: CODE, name: CODE, local_path: REPO, federated: true, mirror_read_only: false, strategy: 'code', pull_strategy: 'rebase', page_count: 4, last_sync_at: '2026-12-19T23:19:31.270Z', archived: false },
  ],
}, null, 2);

const PAGE = `---
type: concept
title: 'CEO Plan: zorblaxput billing retries'
trust_tier: agent_written
source_kind: put_page
tags:
  - ceo-plan
  - zorblaxput-billing-retries
---

# CEO Plan: zorblaxput billing retries
`;

const notFound = (slug: string, hint: string): ExecResult => ({
  status: 1,
  stdout: '',
  stderr: `Error [page_not_found]: Page not found: ${slug}\nFix: ${hint}\nDocs: https://github.com/garrytan/gbrain/blob/v0.60.866.0/docs/guides/error-codes.md#page_not_found\n`,
});

interface Call { args: string[]; cwd?: string; timeoutMs: number }

/**
 * A gbrain that behaves like the real one: `get --source` looks in that source
 * only; `get` without it reads the pinned source from a pinned directory and
 * every federated source elsewhere.
 */
function fakeGbrain(world: { pages: Record<string, string[]>; pins?: Record<string, string>; sourcesList?: ExecResult }) {
  const calls: Call[] = [];
  const has = (src: string, slug: string) => (world.pages[src] ?? []).includes(slug);
  const exec: GbrainExec = (args, opts) => {
    calls.push({ args: [...args], cwd: opts.cwd, timeoutMs: opts.timeoutMs });
    if (args[0] === 'sources' && args[1] === 'list') return world.sourcesList ?? { status: 0, stdout: SOURCES_LIST, stderr: '' };
    if (args[0] === 'get') {
      const slug = args[1]!;
      const at = args.indexOf('--source');
      if (at >= 0) {
        const src = args[at + 1]!;
        return has(src, slug) ? { status: 0, stdout: PAGE, stderr: '' } : notFound(slug, `gbrain get ${slug} --source ${CODE} --brain host`);
      }
      const pin = opts.cwd ? world.pins?.[opts.cwd] : undefined;
      const visible = pin ? has(pin, slug) : Object.keys(world.pages).some(src => has(src, slug));
      return visible ? { status: 0, stdout: PAGE, stderr: '' } : notFound(slug, 'Check the slug or use --fuzzy');
    }
    return { status: 1, stdout: '', stderr: `unexpected gbrain ${args.join(' ')}` };
  };
  return { exec, calls };
}

const PINNED = { [REPO]: CODE };

describe('roundTrip against recorded gbrain behavior', () => {
  test('put from the pinned repo root: the page sits in the code source -> wrong_source', () => {
    const g = fakeGbrain({ pages: { [CODE]: [SLUG] }, pins: PINNED });
    const v = roundTrip({ slug: SLUG, cwd: REPO, memorySource: MEM, exec: g.exec });
    expect(v.class).toBe('wrong_source');
    expect(v.foundIn).toEqual([CODE]);
    expect(v.repair).toBe(`Save it to the memory source: gbrain put "${SLUG}" --source ${MEM} < "<page-file>"`);
  });

  test('page in the memory source, read from the pinned repo root -> scope_too_narrow', () => {
    const g = fakeGbrain({ pages: { [MEM]: [SLUG] }, pins: PINNED });
    const v = roundTrip({ slug: SLUG, cwd: REPO, memorySource: MEM, exec: g.exec });
    expect(v.class).toBe('scope_too_narrow');
    expect(v.foundIn).toEqual([MEM]);
    expect(v.repair).toBe(`Reads from this directory miss it; read it with: gbrain get "${SLUG}" --source ${MEM}`);
  });

  test('page in the memory source, read from an unpinned directory -> found', () => {
    const g = fakeGbrain({ pages: { [MEM]: [SLUG] }, pins: PINNED });
    const v = roundTrip({ slug: SLUG, cwd: OUTSIDE, memorySource: MEM, exec: g.exec });
    expect(v).toEqual({ class: 'found', slug: SLUG, memorySource: MEM, foundIn: [MEM], repair: 'Nothing to repair.' });
  });

  test('page nowhere -> not_stored', () => {
    const g = fakeGbrain({ pages: {}, pins: PINNED });
    const v = roundTrip({ slug: SLUG, cwd: REPO, memorySource: MEM, exec: g.exec });
    expect(v.class).toBe('not_stored');
    expect(v.foundIn).toEqual([]);
  });

  test('no gstack memory source registered -> no_memory_source, and no page lookups are made', () => {
    const g = fakeGbrain({ pages: { [CODE]: [SLUG] }, pins: PINNED });
    const v = roundTrip({ slug: SLUG, cwd: REPO, memorySource: null, exec: g.exec });
    expect(v.class).toBe('no_memory_source');
    expect(g.calls.map(c => c.args[0])).toEqual(['sources']);
  });

  test('memory source id that gbrain does not list -> no_memory_source', () => {
    const g = fakeGbrain({ pages: { [CODE]: [SLUG] }, pins: PINNED });
    const v = roundTrip({ slug: SLUG, cwd: REPO, memorySource: 'gstack-artifacts-gone', exec: g.exec });
    expect(v.class).toBe('no_memory_source');
    expect(v.memorySource).toBeNull();
  });

  test('archived sources are not searched', () => {
    const list = JSON.parse(SOURCES_LIST);
    list.sources[2].archived = true;
    const g = fakeGbrain({ pages: { [CODE]: [SLUG] }, pins: PINNED, sourcesList: { status: 0, stdout: JSON.stringify(list), stderr: '' } });
    const v = roundTrip({ slug: SLUG, cwd: OUTSIDE, memorySource: MEM, exec: g.exec });
    expect(g.calls.some(c => c.args.includes(CODE))).toBe(false);
    expect(v.foundIn).toEqual([]);
  });
});

describe('roundTrip when gbrain cannot answer', () => {
  test('gbrain missing on POSIX (spawn ENOENT) -> gbrain_unavailable', () => {
    const exec: GbrainExec = () => ({ status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawnSync gbrain ENOENT'), { code: 'ENOENT' }) });
    const v = roundTrip({ slug: SLUG, cwd: REPO, memorySource: MEM, exec });
    expect(v.class).toBe('gbrain_unavailable');
    expect(v.repair).toBe('Not checked: gbrain sources list failed: spawnSync gbrain ENOENT. Run gbrain doctor.');
  });

  test('gbrain missing on Windows (cmd.exe not recognized) -> gbrain_unavailable', () => {
    const exec: GbrainExec = () => ({ status: 1, stdout: '', stderr: "'gbrain' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n" });
    const v = roundTrip({ slug: SLUG, cwd: REPO, memorySource: MEM, exec });
    expect(v.class).toBe('gbrain_unavailable');
    expect(v.repair).toBe("Not checked: gbrain sources list failed: 'gbrain' is not recognized as an internal or external command. Run gbrain doctor.");
  });

  test('unreadable sources list -> gbrain_unavailable, not no_memory_source', () => {
    const g = fakeGbrain({ pages: {}, sourcesList: { status: 0, stdout: 'Setting up local brain...\n{"sources": ', stderr: '' } });
    const v = roundTrip({ slug: SLUG, cwd: REPO, memorySource: MEM, exec: g.exec });
    expect(v.class).toBe('gbrain_unavailable');
    expect(v.repair).toBe('Not checked: gbrain sources list returned unreadable output. Run gbrain doctor.');
  });

  test('JSON without a sources array -> gbrain_unavailable', () => {
    const g = fakeGbrain({ pages: {}, sourcesList: { status: 0, stdout: '{"status":"ok"}', stderr: '' } });
    expect(roundTrip({ slug: SLUG, cwd: REPO, memorySource: MEM, exec: g.exec }).class).toBe('gbrain_unavailable');
  });

  test('a lookup that fails for another reason than page_not_found is not read as "not stored"', () => {
    const g = fakeGbrain({ pages: {}, pins: PINNED });
    const exec: GbrainExec = (args, opts) =>
      args.includes('--source') && args.includes(MEM)
        ? { status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawnSync gbrain ETIMEDOUT'), { code: 'ETIMEDOUT' }) }
        : g.exec(args, opts);
    const v = roundTrip({ slug: SLUG, cwd: REPO, memorySource: MEM, exec, timeoutMs: 5000 });
    expect(v.class).toBe('gbrain_unavailable');
    expect(v.repair).toBe(`Not checked: gbrain get --source ${MEM} timed out after 5000 ms. Run gbrain doctor.`);
  });

  test('a reader read that fails with an unknown error -> gbrain_unavailable', () => {
    const g = fakeGbrain({ pages: { [MEM]: [SLUG] }, pins: PINNED });
    const exec: GbrainExec = (args, opts) =>
      args[0] === 'get' && !args.includes('--source')
        ? { status: 1, stdout: '', stderr: 'Error [database_locked]: PGLite is held by another process\n' }
        : g.exec(args, opts);
    const v = roundTrip({ slug: SLUG, cwd: REPO, memorySource: MEM, exec });
    expect(v.class).toBe('gbrain_unavailable');
    expect(v.repair).toBe('Not checked: gbrain get failed: Error [database_locked]: PGLite is held by another process. Run gbrain doctor.');
  });
});

describe('roundTrip side effects', () => {
  test('issues only `sources list --json` and `get`; lookups run outside the repo, the reader runs in it without --source', () => {
    const g = fakeGbrain({ pages: { [CODE]: [SLUG] }, pins: PINNED });
    roundTrip({ slug: SLUG, cwd: REPO, memorySource: MEM, exec: g.exec, timeoutMs: 7000 });
    expect(g.calls).toEqual([
      { args: ['sources', 'list', '--json'], cwd: undefined, timeoutMs: 7000 },
      { args: ['get', SLUG, '--source', 'default'], cwd: undefined, timeoutMs: 7000 },
      { args: ['get', SLUG, '--source', MEM], cwd: undefined, timeoutMs: 7000 },
      { args: ['get', SLUG, '--source', CODE], cwd: undefined, timeoutMs: 7000 },
      { args: ['get', SLUG], cwd: REPO, timeoutMs: 7000 },
    ]);
    const writes = g.calls.filter(c => ['put', 'sync', 'delete', 'import', 'init'].includes(c.args[0]!) || (c.args[0] === 'sources' && c.args[1] !== 'list'));
    expect(writes).toEqual([]);
  });

  test('an invalid slug is refused before gbrain is called', () => {
    const g = fakeGbrain({ pages: {} });
    expect(() => roundTrip({ slug: '--source', cwd: REPO, memorySource: MEM, exec: g.exec }))
      .toThrow('invalid slug "--source": use letters, digits, ".", "_", "-" and "/", and do not start with "-"');
    expect(g.calls).toEqual([]);
  });
});

describe('formatVerdict and runRoundTripCli', () => {
  test('one line: class, where the page lives, the memory source and the repair', () => {
    const g = fakeGbrain({ pages: { [CODE]: [SLUG] }, pins: PINNED });
    const line = formatVerdict(roundTrip({ slug: SLUG, cwd: REPO, memorySource: MEM, exec: g.exec }));
    expect(line).toBe(`wrong_source: ${SLUG} is in ${CODE} (memory source: ${MEM}). Save it to the memory source: gbrain put "${SLUG}" --source ${MEM} < "<page-file>"`);
  });

  test('a page in no source and no memory source read "no source" and "none"', () => {
    const line = formatVerdict({ class: 'no_memory_source', slug: SLUG, memorySource: null, foundIn: [], repair: 'Register the gstack memory source: run /setup-gbrain.' });
    expect(line).toBe(`no_memory_source: ${SLUG} is in no source (memory source: none). Register the gstack memory source: run /setup-gbrain.`);
  });

  test('exit 1 and the line when the page is not where the next session reads', () => {
    const g = fakeGbrain({ pages: { [CODE]: [SLUG] }, pins: PINNED });
    const r = runRoundTripCli(['--slug', SLUG], { env: CLI_ENV, cwd: REPO, exec: g.exec, memorySource: () => MEM });
    expect(r.code).toBe(1);
    expect(r.stdout).toBe(`wrong_source: ${SLUG} is in ${CODE} (memory source: ${MEM}). Save it to the memory source: gbrain put "${SLUG}" --source ${MEM} < "<page-file>"\n`);
    expect(r.stderr).toBe('');
  });

  test('exit 0 on found; --json prints the verdict', () => {
    const g = fakeGbrain({ pages: { [MEM]: [SLUG] } });
    const r = runRoundTripCli(['--slug', SLUG, '--json'], { env: CLI_ENV, cwd: OUTSIDE, exec: g.exec, memorySource: () => MEM });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ class: 'found', slug: SLUG, memorySource: MEM, foundIn: [MEM], repair: 'Nothing to repair.' });
  });

  test('exit 0 when gbrain is unavailable: gstack keeps working without gbrain', () => {
    const exec: GbrainExec = () => ({ status: null, stdout: '', stderr: '', error: new Error('spawnSync gbrain ENOENT') });
    const r = runRoundTripCli(['--slug', SLUG], { env: CLI_ENV, cwd: REPO, exec, memorySource: () => null });
    expect(r.code).toBe(0);
    expect(r.stdout.startsWith('gbrain_unavailable: ')).toBe(true);
  });

  test.each([
    [[], USAGE_LINE],
    [['--slug'], USAGE_LINE],
    [['--slug', SLUG, '--bogus'], `unknown argument: --bogus\n${USAGE_LINE}`],
    [['--slug', 'a b'], 'invalid slug "a b": use letters, digits, ".", "_", "-" and "/", and do not start with "-"\n'],
  ])('exit 2 on bad arguments %j, with no gbrain call', (argv, stderr) => {
    const g = fakeGbrain({ pages: {} });
    let asked = false;
    const r = runRoundTripCli(argv as string[], { env: CLI_ENV, cwd: REPO, exec: g.exec, memorySource: () => { asked = true; return MEM; } });
    expect(r).toEqual({ code: 2, stdout: '', stderr });
    expect(g.calls).toEqual([]);
    expect(asked).toBe(false);
  });
});

describe('bin/gstack-brain-roundtrip (subprocess, gbrain absent)', () => {
  const sandboxEnv = (): NodeJS.ProcessEnv => {
    const home = join(tmpdir(), `brain-roundtrip-bin-${process.pid}`);
    // PATH keeps only the system shell directory, so `gbrain` cannot resolve.
    const sysPath = process.platform === 'win32' ? join(process.env.SystemRoot || 'C:\\Windows', 'System32') : '/usr/bin:/bin';
    return {
      PATH: sysPath, Path: sysPath, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
      HOME: home, USERPROFILE: home, GBRAIN_HOME: home, GSTACK_HOME: join(home, '.gstack'),
    };
  };

  test('prints gbrain_unavailable and exits 0', () => {
    const r = spawnSync(process.execPath, [BIN, '--slug', SLUG], { cwd: tmpdir(), env: sandboxEnv(), encoding: 'utf-8', timeout: 60_000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^gbrain_unavailable: could not check ceo-plans\/zorblaxput-billing-retries\. Not checked: gbrain sources list failed: .+\. Run gbrain doctor\.\n$/);
  }, 60_000);

  test('exits 2 with the usage line when --slug is missing', () => {
    const r = spawnSync(process.execPath, [BIN], { cwd: tmpdir(), env: sandboxEnv(), encoding: 'utf-8', timeout: 60_000 });
    expect(r.status).toBe(2);
    expect(r.stderr).toBe(USAGE_LINE);
  }, 60_000);
});
