/**
 * lib/brain-health-log.ts + the --repair / --recheck modes of
 * bin/gstack-brain-roundtrip: every check is remembered, and every page that
 * was seen failing is checked again until it is found.
 *
 * Value: protects=each round trip leaves one metadata-only line in
 * brain-health.jsonl, --recheck replays exactly the pages whose latest check
 * failed, and a broken log never breaks the check; fails_when=page content
 * reaches the log, a fixed page keeps being rechecked, a failing one is
 * forgotten, or a log write error changes the verdict or exit code;
 * why_new=the round trip forgot every failure as soon as it printed it;
 * seam=exec injection mirrors spawnGbrain, GSTACK_HOME isolates the state root
 *
 * Gate-tier, free: no real gbrain, no network. State lives in a temp root.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, appendFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { brainHealthLogPath, readBrainHealth, pendingRechecks, type BrainHealthEntry } from '../lib/brain-health-log';
import { runRoundTripCli, type GbrainExec, type ExecResult } from '../lib/brain-roundtrip';

const MEM = 'gstack-artifacts-e2euser';
const CODE = 'gstack-code-acme-app-281771c8';
const SLUG = 'ceo-plans/zorblaxput-billing-retries';
const SLUG2 = 'retros/zorblaxput-week-51';
const BODY = '# CEO Plan: zorblaxput billing retries\n\nSECRET-PLAN-BODY retries move to a durable queue.';
const PAGE = `---\ntitle: 'CEO Plan'\n---\n\n${BODY}\n`;
const NOW = () => new Date('2026-12-20T12:00:00.000Z');

let root = '';
let repo = '';
let outside = '';
let env: NodeJS.ProcessEnv = {};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'brain-health-'));
  repo = mkdtempSync(join(root, 'acme-app-'));
  outside = mkdtempSync(join(root, 'outside-'));
  env = { ...process.env, GSTACK_HOME: join(root, 'state') };
  delete env.GSTACK_STATE_ROOT;
  delete env.GSTACK_STATE_DIR;
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const notFound = (slug: string): ExecResult => ({ status: 1, stdout: '', stderr: `Error [page_not_found]: Page not found: ${slug}\n` });

function fakeGbrain(pages: Record<string, string[]>, pins: () => Record<string, string>) {
  const writes: string[][] = [];
  const has = (src: string, slug: string) => (pages[src] ?? []).includes(slug);
  const exec: GbrainExec = (args, opts) => {
    if (args[0] === 'sources') return { status: 0, stdout: JSON.stringify({ sources: [MEM, CODE].map(id => ({ id, archived: false })) }), stderr: '' };
    const at = args.indexOf('--source');
    const src = at >= 0 ? args[at + 1]! : undefined;
    const slug = args[1]!;
    if (args[0] === 'get') {
      if (src) {
        if (!has(src, slug)) return notFound(slug);
        return args.includes('--json')
          ? { status: 0, stdout: JSON.stringify({ content: PAGE, compiled_truth: BODY, chars: PAGE.length }), stderr: '' }
          : { status: 0, stdout: PAGE, stderr: '' };
      }
      const pin = opts.cwd ? pins()[opts.cwd] : undefined;
      const seen = pin ? has(pin, slug) : Object.keys(pages).some(s => has(s, slug));
      return seen ? { status: 0, stdout: PAGE, stderr: '' } : notFound(slug);
    }
    if (args[0] === 'put' && src) {
      writes.push([...args]);
      (pages[src] ??= []).push(slug);
      return { status: 0, stdout: '{}', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: 'unexpected' };
  };
  return { exec, writes };
}

const cli = (argv: string[], exec: GbrainExec, cwd = repo) =>
  runRoundTripCli(argv, { cwd, env, exec, memorySource: () => MEM, receipt: () => undefined, now: NOW });

describe('brain-health.jsonl', () => {
  test('lives under the gstack state root', () => {
    expect(brainHealthLogPath(env)).toBe(join(root, 'state', 'brain-health.jsonl'));
  });

  test('a check writes one metadata line, never the page content', () => {
    const g = fakeGbrain({ [CODE]: [SLUG] }, () => ({ [repo]: CODE }));
    const r = cli(['--slug', SLUG], g.exec);
    expect(r.code).toBe(1);
    const entries = readBrainHealth(env);
    expect(entries).toEqual([{
      ts: '2026-12-20T12:00:00.000Z', slug: SLUG, cwd: repo, memorySource: MEM,
      before: 'wrong_source', action: 'none', reason: 'check only', after: 'wrong_source', foundIn: [CODE],
    } satisfies BrainHealthEntry]);
    const raw = readFileSync(brainHealthLogPath(env), 'utf-8');
    expect(raw).not.toContain('SECRET-PLAN-BODY');
    expect(raw.endsWith('\n')).toBe(true);
  });

  test('a repair records the copy and the re-measured class', () => {
    const g = fakeGbrain({ [CODE]: [SLUG] }, () => ({ [repo]: CODE }));
    const r = cli(['--slug', SLUG, '--repair'], g.exec);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(
      `wrong_source: ${SLUG} is in ${CODE} (memory source: ${MEM}). Save it to the memory source: gbrain put "${SLUG}" --source ${MEM} < "<page-file>"\n`
      + `repaired: copied ${SLUG} from ${CODE} to ${MEM}\n`
      + `now found: ${SLUG} is in ${MEM}, ${CODE} (memory source: ${MEM}). Nothing to repair.\n`,
    );
    const [e] = readBrainHealth(env);
    expect(e).toMatchObject({ before: 'wrong_source', action: 'copied', after: 'found', foundIn: [MEM, CODE] });
    expect(readFileSync(brainHealthLogPath(env), 'utf-8')).not.toContain('SECRET-PLAN-BODY');
  });

  test('--repair --json prints before, repair and after', () => {
    const g = fakeGbrain({ [CODE]: [SLUG] }, () => ({ [repo]: CODE }));
    const out = JSON.parse(cli(['--slug', SLUG, '--repair', '--json'], g.exec).stdout);
    expect(out.before.class).toBe('wrong_source');
    expect(out.repair).toEqual({ action: 'copied', from: CODE, to: MEM, reason: `copied ${SLUG} from ${CODE} to ${MEM}` });
    expect(out.after.class).toBe('found');
  });

  test('a class that is not auto-repaired says so and keeps exit 1', () => {
    const g = fakeGbrain({}, () => ({ [repo]: CODE }));
    const r = cli(['--slug', SLUG, '--repair'], g.exec);
    expect(r.code).toBe(1);
    expect(r.stdout.split('\n')[1]).toBe('not repaired automatically: no stored copy to repair from; save the page again');
    expect(g.writes).toEqual([]);
  });

  test('a corrupt line is skipped on read', () => {
    const g = fakeGbrain({ [CODE]: [SLUG] }, () => ({ [repo]: CODE }));
    cli(['--slug', SLUG], g.exec);
    appendFileSync(brainHealthLogPath(env), '{"slug": "half-writ\n');
    cli(['--slug', SLUG2], g.exec);
    expect(readBrainHealth(env).map(e => e.slug)).toEqual([SLUG, SLUG2]);
  });

  test('a log that cannot be written warns on stderr and changes nothing else', () => {
    writeFileSync(join(root, 'state'), 'a file where the state dir should be');
    const g = fakeGbrain({ [MEM]: [SLUG] }, () => ({}));
    const r = cli(['--slug', SLUG], g.exec, outside);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`found: ${SLUG} is in ${MEM} (memory source: ${MEM}). Nothing to repair.\n`);
    expect(r.stderr).toMatch(/^warning: brain health log not written: .+\n$/);
  });

  test('bad arguments write nothing', () => {
    const g = fakeGbrain({}, () => ({}));
    expect(cli(['--slug', 'a b'], g.exec).code).toBe(2);
    expect(existsSync(brainHealthLogPath(env))).toBe(false);
  });
});

describe('--recheck: every failure seen becomes a standing check', () => {
  test('pendingRechecks keeps the latest entry per page and directory, and only failures', () => {
    const pins = { [repo]: CODE };
    const g = fakeGbrain({ [CODE]: [SLUG, SLUG2] }, () => pins);
    cli(['--slug', SLUG], g.exec);
    cli(['--slug', SLUG2], g.exec);
    cli(['--slug', SLUG, '--repair'], g.exec); // SLUG is now found
    expect(pendingRechecks(env)).toEqual([{ slug: SLUG2, cwd: repo }]);
  });

  test('replays only the failing pages, then summarizes; exit 1 while one still fails', () => {
    const g = fakeGbrain({ [CODE]: [SLUG, SLUG2] }, () => ({ [repo]: CODE }));
    cli(['--slug', SLUG], g.exec);
    cli(['--slug', SLUG2], g.exec);
    cli(['--slug', SLUG, '--repair'], g.exec);
    const r = cli(['--recheck'], g.exec, outside);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe(
      `wrong_source: ${SLUG2} is in ${CODE} (memory source: ${MEM}). Save it to the memory source: gbrain put "${SLUG2}" --source ${MEM} < "<page-file>"\n`
      + 'recheck: 1 checked, 0 found, 1 still failing\n',
    );
  });

  test('--recheck --repair fixes them and the next recheck has nothing left', () => {
    const g = fakeGbrain({ [CODE]: [SLUG, SLUG2] }, () => ({ [repo]: CODE }));
    cli(['--slug', SLUG], g.exec);
    cli(['--slug', SLUG2], g.exec);
    const r = cli(['--recheck', '--repair'], g.exec, outside);
    expect(r.code).toBe(0);
    expect(r.stdout.endsWith('recheck: 2 checked, 2 found, 0 still failing\n')).toBe(true);
    expect(g.writes.map(w => w[1])).toEqual([SLUG, SLUG2]);
    expect(cli(['--recheck'], g.exec, outside).stdout).toBe('recheck: no failing pages in the brain health log\n');
  });

  test('rechecks from the directory where the failure was seen', () => {
    const seen: (string | undefined)[] = [];
    const g = fakeGbrain({ [CODE]: [SLUG] }, () => ({ [repo]: CODE }));
    cli(['--slug', SLUG], g.exec);
    const spy: GbrainExec = (a, o) => { if (a[0] === 'get' && !a.includes('--source')) seen.push(o.cwd); return g.exec(a, o); };
    cli(['--recheck'], spy, outside);
    expect(seen).toEqual([repo]);
  });

  test('a page whose directory is gone is skipped, not counted', () => {
    const g = fakeGbrain({ [CODE]: [SLUG] }, () => ({ [repo]: CODE }));
    cli(['--slug', SLUG], g.exec);
    rmSync(repo, { recursive: true, force: true });
    const r = cli(['--recheck'], g.exec, outside);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`recheck: skipped ${SLUG}: its directory no longer exists\nrecheck: 0 checked, 0 found, 0 still failing\n`);
  });

  test('an empty or missing log has nothing to recheck', () => {
    const g = fakeGbrain({}, () => ({}));
    expect(cli(['--recheck'], g.exec)).toEqual({ code: 0, stdout: 'recheck: no failing pages in the brain health log\n', stderr: '' });
  });

  test.each([
    [['--slug', SLUG, '--recheck']],
    [['--recheck', '--slug', SLUG]],
  ])('%j: --slug and --recheck together exit 2', argv => {
    const g = fakeGbrain({}, () => ({}));
    const r = cli(argv, g.exec);
    expect(r.code).toBe(2);
    expect(r.stderr).toBe('--slug and --recheck cannot be used together\nusage: gstack-brain-roundtrip (--slug <slug> | --recheck) [--repair] [--json]\n');
  });
});
