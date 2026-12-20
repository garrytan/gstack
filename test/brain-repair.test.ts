/**
 * lib/brain-repair.ts: the safe self-repair of a brain round trip.
 *
 * Value: protects=a page saved into the wrong gbrain source is copied, whole
 * and unchanged, into the gstack memory source, and the round trip is measured
 * again before anything is called repaired; fails_when=the repair deletes or
 * overwrites a page, copies a truncated or ambiguous page, skips the egress
 * receipt, trusts the put instead of re-measuring, or writes for a class it
 * must not touch; why_new=the round trip (#5675) only reports, so every
 * wrong_source save stayed lost until a human typed the repair; seam=exec
 * injection mirrors spawnGbrain, receipt injection mirrors writeReceipt
 *
 * Gate-tier, free: no real gbrain, no network.
 */

import { describe, test, expect } from 'bun:test';
import { repairRoundTrip, NOT_AUTO_REPAIRED, type ReceiptWriter } from '../lib/brain-repair';
import type { GbrainExec, ExecResult } from '../lib/brain-roundtrip';

const MEM = 'gstack-artifacts-e2euser';
const CODE = 'gstack-code-acme-app-281771c8';
const OTHER = 'gstack-code-other-app';
const SLUG = 'ceo-plans/zorblaxput-billing-retries';
const REPO = '/sb/work/acme-app';
const OUTSIDE = '/sb/work/outside-dir';

const BODY = '# CEO Plan: zorblaxput billing retries\n\nRetries move to a durable queue.';
const PAGE = `---\ntype: concept\ntitle: 'CEO Plan: zorblaxput billing retries'\ntrust_tier: agent_written\ntags:\n  - ceo-plan\n---\n\n${BODY}\n`;

const sourcesList = (ids: string[]) =>
  JSON.stringify({ sources: ids.map(id => ({ id, name: id, local_path: `/sb/${id}`, federated: true, archived: false })) });

const notFound = (slug: string): ExecResult => ({
  status: 1, stdout: '', stderr: `Error [page_not_found]: Page not found: ${slug}\nFix: Check the slug or use --fuzzy\n`,
});

interface Call { args: string[]; cwd?: string; input?: string }
interface Page { content: string; body: string }

/**
 * A gbrain that behaves like the real one, with a mutable store: `put` adds a
 * page to the --source given and refuses to create one that already exists
 * (no --expected-revision); `get` without --source from a pinned directory
 * reads the pinned source only.
 */
function fakeGbrain(world: {
  pages: Record<string, Record<string, Page>>;
  pins?: Record<string, string>;
  sources?: string[];
  override?: (args: string[]) => ExecResult | undefined;
  /** What a put stores, when it must differ from what it was sent. */
  storeAs?: (input: string) => Page;
}) {
  const calls: Call[] = [];
  const ids = world.sources ?? [MEM, CODE];
  const page = (src: string, slug: string) => world.pages[src]?.[slug];
  const exec: GbrainExec = (args, opts) => {
    calls.push({ args: [...args], cwd: opts.cwd, input: opts.input });
    const forced = world.override?.(args);
    if (forced) return forced;
    if (args[0] === 'sources' && args[1] === 'list') return { status: 0, stdout: sourcesList(ids), stderr: '' };
    const at = args.indexOf('--source');
    const src = at >= 0 ? args[at + 1]! : undefined;
    const slug = args[1]!;
    if (args[0] === 'get') {
      if (src) {
        const p = page(src, slug);
        if (!p) return notFound(slug);
        if (!args.includes('--json')) return { status: 0, stdout: p.content, stderr: '' };
        return { status: 0, stdout: JSON.stringify({ slug, source_id: src, compiled_truth: p.body, content: p.content, chars: p.content.length }), stderr: '' };
      }
      const pin = opts.cwd ? world.pins?.[opts.cwd] : undefined;
      const seen = pin ? page(pin, slug) : Object.keys(world.pages).map(s => page(s, slug)).find(Boolean);
      return seen ? { status: 0, stdout: seen.content, stderr: '' } : notFound(slug);
    }
    if (args[0] === 'put' && src) {
      if (page(src, slug)) return { status: 1, stdout: '', stderr: 'Error [revision_conflict]: page exists\n' };
      const stored = world.storeAs ? world.storeAs(opts.input ?? '') : { content: opts.input ?? '', body: BODY };
      (world.pages[src] ??= {})[slug] = stored;
      return { status: 0, stdout: JSON.stringify({ slug, source_id: src, status: 'created_or_updated' }), stderr: '' };
    }
    return { status: 1, stdout: '', stderr: `unexpected gbrain ${args.join(' ')}` };
  };
  return { exec, calls, world };
}

function receipts() {
  const seen: Parameters<ReceiptWriter>[0][] = [];
  const write: ReceiptWriter = r => { seen.push(r); };
  return { seen, write };
}

const writes = (calls: Call[]) => calls.filter(c => c.args[0] !== 'get' && c.args[0] !== 'sources');
const PINNED = { [REPO]: CODE };

describe('repairRoundTrip: wrong_source is copied into the memory source', () => {
  test('copies the page whole, re-measures, and reports found', () => {
    const g = fakeGbrain({ pages: { [CODE]: { [SLUG]: { content: PAGE, body: BODY } } }, pins: PINNED });
    const r = receipts();
    const out = repairRoundTrip({ slug: SLUG, cwd: REPO, memorySource: MEM, exec: g.exec, receipt: r.write });

    expect(out.before.class).toBe('wrong_source');
    expect(out.repair).toEqual({ action: 'copied', from: CODE, to: MEM, reason: `copied ${SLUG} from ${CODE} to ${MEM}` });
    expect(out.after.class).toBe('found');
    expect(out.after.foundIn).toEqual([MEM, CODE]);

    // The one write: put into the memory source, with the exact page on stdin, from gbrain's own dir.
    expect(writes(g.calls)).toEqual([{ args: ['put', SLUG, '--source', MEM], cwd: undefined, input: PAGE }]);
    // Read whole before the write, read the copy back after it.
    const reads = g.calls.filter(c => c.args.includes('--include-content'));
    expect(reads.map(c => c.args)).toEqual([
      ['get', SLUG, '--source', CODE, '--include-content', '--json'],
      ['get', SLUG, '--source', MEM, '--include-content', '--json'],
    ]);
    // The original stays where it was.
    expect(g.world.pages[CODE]![SLUG]!.content).toBe(PAGE);
  });

  test('writes a content-free egress receipt before the put', () => {
    const g = fakeGbrain({ pages: { [CODE]: { [SLUG]: { content: PAGE, body: BODY } } }, pins: PINNED });
    const order: string[] = [];
    const exec: GbrainExec = (args, opts) => { if (args[0] === 'put') order.push('put'); return g.exec(args, opts); };
    const seen: Parameters<ReceiptWriter>[0][] = [];
    repairRoundTrip({ slug: SLUG, cwd: REPO, memorySource: MEM, exec, receipt: x => { order.push('receipt'); seen.push(x); } });
    expect(order).toEqual(['receipt', 'put']);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.sink).toBe('gbrain');
    expect(seen[0]!.bytes).toBe(Buffer.byteLength(PAGE));
    expect(seen[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(seen[0])).not.toContain('durable queue');
  });

  test('never deletes, forces, syncs or touches the pin', () => {
    const g = fakeGbrain({ pages: { [CODE]: { [SLUG]: { content: PAGE, body: BODY } } }, pins: PINNED });
    repairRoundTrip({ slug: SLUG, cwd: REPO, memorySource: MEM, exec: g.exec, receipt: receipts().write });
    const flat = g.calls.flatMap(c => c.args);
    for (const bad of ['delete', '--force', 'sync', 'sources add', 'remove', '--expected-revision']) {
      expect(flat.join(' ')).not.toContain(bad);
    }
  });

  test('a second pass finds nothing to repair and writes nothing', () => {
    const g = fakeGbrain({ pages: { [CODE]: { [SLUG]: { content: PAGE, body: BODY } } }, pins: PINNED });
    repairRoundTrip({ slug: SLUG, cwd: REPO, memorySource: MEM, exec: g.exec, receipt: receipts().write });
    g.calls.length = 0;
    const again = repairRoundTrip({ slug: SLUG, cwd: REPO, memorySource: MEM, exec: g.exec, receipt: receipts().write });
    expect(again.before.class).toBe('found');
    expect(again.repair.action).toBe('none');
    expect(writes(g.calls)).toEqual([]);
  });
});

describe('repairRoundTrip refuses what it cannot copy safely', () => {
  // gbrain's read contract (src/core/ops/get-page-body.ts): a partial shape (outline or
  // window) never carries `content`, so only a read with `content` is the whole page.
  // `chars` is not the length of `content` and must not be used to judge it.
  test('a whole page whose chars count differs from its content length is still copied', () => {
    const g = fakeGbrain({
      pages: { [CODE]: { [SLUG]: { content: PAGE, body: BODY } } }, pins: PINNED,
      override: a => a.includes('--include-content') && a.includes(CODE)
        ? { status: 0, stdout: JSON.stringify({ slug: SLUG, compiled_truth: BODY, content: PAGE, chars: PAGE.length + 61 }), stderr: '' }
        : undefined,
    });
    const out = repairRoundTrip({ slug: SLUG, cwd: REPO, memorySource: MEM, exec: g.exec, receipt: receipts().write });
    expect(out.repair.action).toBe('copied');
    expect(writes(g.calls)).toEqual([{ args: ['put', SLUG, '--source', MEM], cwd: undefined, input: PAGE }]);
  });

  test('a windowed read (outline, window, next_cursor, no content) is refused, with no put and no receipt', () => {
    const g = fakeGbrain({
      pages: { [CODE]: { [SLUG]: { content: PAGE, body: BODY } } }, pins: PINNED,
      override: a => a.includes('--include-content')
        ? { status: 0, stdout: JSON.stringify({ slug: SLUG, size: { total_bytes: 300000 }, window: { text: PAGE.slice(0, 40) }, next_cursor: 'gpw1.abc' }), stderr: '' }
        : undefined,
    });
    const r = receipts();
    const out = repairRoundTrip({ slug: SLUG, cwd: REPO, memorySource: MEM, exec: g.exec, receipt: r.write });
    expect(out.repair).toEqual({ action: 'refused', from: CODE, to: MEM, reason: `gbrain returned no readable page content from ${CODE}` });
    expect(out.after).toEqual(out.before);
    expect(writes(g.calls)).toEqual([]);
    expect(r.seen).toEqual([]);
  });

  test('a read without content is refused', () => {
    const g = fakeGbrain({
      pages: { [CODE]: { [SLUG]: { content: PAGE, body: BODY } } }, pins: PINNED,
      override: a => a.includes('--include-content') ? { status: 0, stdout: '{"slug":"x"}', stderr: '' } : undefined,
    });
    const out = repairRoundTrip({ slug: SLUG, cwd: REPO, memorySource: MEM, exec: g.exec, receipt: receipts().write });
    expect(out.repair.action).toBe('refused');
    expect(out.repair.reason).toBe(`gbrain returned no readable page content from ${CODE}`);
    expect(writes(g.calls)).toEqual([]);
  });

  test('copies that differ between two sources are refused: no guessing', () => {
    const g = fakeGbrain({
      sources: [MEM, CODE, OTHER],
      pages: {
        [CODE]: { [SLUG]: { content: PAGE, body: BODY } },
        [OTHER]: { [SLUG]: { content: PAGE.replace('durable', 'flaky'), body: BODY.replace('durable', 'flaky') } },
      },
      pins: PINNED,
    });
    const out = repairRoundTrip({ slug: SLUG, cwd: REPO, memorySource: MEM, exec: g.exec, receipt: receipts().write });
    expect(out.repair).toEqual({
      action: 'refused', from: CODE, to: MEM,
      reason: `the page differs between ${CODE} and ${OTHER}; copy the right one by hand`,
    });
    expect(writes(g.calls)).toEqual([]);
  });

  test('identical copies in two sources: the first listed one is copied', () => {
    const g = fakeGbrain({
      sources: [MEM, CODE, OTHER],
      pages: { [CODE]: { [SLUG]: { content: PAGE, body: BODY } }, [OTHER]: { [SLUG]: { content: PAGE, body: BODY } } },
      pins: PINNED,
    });
    const out = repairRoundTrip({ slug: SLUG, cwd: REPO, memorySource: MEM, exec: g.exec, receipt: receipts().write });
    expect(out.repair.action).toBe('copied');
    expect(out.repair.from).toBe(CODE);
  });

  test('a receipt that cannot be written stops the copy before the put', () => {
    const g = fakeGbrain({ pages: { [CODE]: { [SLUG]: { content: PAGE, body: BODY } } }, pins: PINNED });
    const out = repairRoundTrip({
      slug: SLUG, cwd: REPO, memorySource: MEM, exec: g.exec,
      receipt: () => { throw new Error('Egress ledger is locked: /sb/ledger.lock'); },
    });
    expect(out.repair).toEqual({ action: 'refused', from: CODE, to: MEM, reason: 'egress receipt failed: Egress ledger is locked: /sb/ledger.lock' });
    expect(writes(g.calls)).toEqual([]);
    expect(out.after.class).toBe('wrong_source');
  });
});

describe('repairRoundTrip reports failures honestly', () => {
  test('a failed put is reported as failed, and the re-measure still says wrong_source', () => {
    const g = fakeGbrain({
      pages: { [CODE]: { [SLUG]: { content: PAGE, body: BODY } } }, pins: PINNED,
      override: a => a[0] === 'put' ? { status: 1, stdout: '', stderr: 'Error [db_locked]: database is locked\n' } : undefined,
    });
    const out = repairRoundTrip({ slug: SLUG, cwd: REPO, memorySource: MEM, exec: g.exec, receipt: receipts().write });
    expect(out.repair).toEqual({ action: 'failed', from: CODE, to: MEM, reason: 'gbrain put --source gstack-artifacts-e2euser failed: Error [db_locked]: database is locked' });
    expect(out.after.class).toBe('wrong_source');
  });

  test('a copy that reads back different from the original is a failed repair', () => {
    const g = fakeGbrain({
      pages: { [CODE]: { [SLUG]: { content: PAGE, body: BODY } } }, pins: PINNED,
      storeAs: input => ({ content: input, body: '# CEO Plan: zorblaxput billing retries' }),
    });
    const out = repairRoundTrip({ slug: SLUG, cwd: REPO, memorySource: MEM, exec: g.exec, receipt: receipts().write });
    expect(out.repair).toEqual({ action: 'failed', from: CODE, to: MEM, reason: `the copy in ${MEM} does not match the page in ${CODE}` });
    // Re-measured anyway: the page is there, so the class follows the measure, not the hope.
    expect(out.after.class).toBe('found');
  });
});

describe('repairRoundTrip never writes for the other classes', () => {
  const cases: [string, Parameters<typeof fakeGbrain>[0], string, string | null][] = [
    ['scope_too_narrow', { pages: { [MEM]: { [SLUG]: { content: PAGE, body: BODY } } }, pins: PINNED }, REPO, MEM],
    ['not_stored', { pages: {}, pins: PINNED }, REPO, MEM],
    ['no_memory_source', { pages: { [CODE]: { [SLUG]: { content: PAGE, body: BODY } } }, pins: PINNED }, REPO, null],
    ['gbrain_unavailable', { pages: {}, override: () => ({ status: null, stdout: '', stderr: '', error: new Error('spawnSync gbrain ENOENT') }) }, REPO, MEM],
  ];
  test.each(cases)('%s: not repaired automatically, zero writes, no receipt', (cls, world, cwd, mem) => {
    const g = fakeGbrain(world);
    const r = receipts();
    const out = repairRoundTrip({ slug: SLUG, cwd, memorySource: mem, exec: g.exec, receipt: r.write });
    expect(out.before.class).toBe(cls);
    expect(out.repair).toEqual({ action: 'none', reason: NOT_AUTO_REPAIRED[cls as keyof typeof NOT_AUTO_REPAIRED] });
    expect(out.after).toEqual(out.before);
    expect(writes(g.calls)).toEqual([]);
    expect(r.seen).toEqual([]);
  });

  test('found: nothing to repair', () => {
    const g = fakeGbrain({ pages: { [MEM]: { [SLUG]: { content: PAGE, body: BODY } } } });
    const out = repairRoundTrip({ slug: SLUG, cwd: OUTSIDE, memorySource: MEM, exec: g.exec, receipt: receipts().write });
    expect(out.repair).toEqual({ action: 'none', reason: 'Nothing to repair.' });
    expect(writes(g.calls)).toEqual([]);
  });

  test('every non-found class has a stated reason', () => {
    expect(Object.keys(NOT_AUTO_REPAIRED).sort()).toEqual(['gbrain_unavailable', 'no_memory_source', 'not_stored', 'scope_too_narrow']);
    expect(NOT_AUTO_REPAIRED.scope_too_narrow).toContain('code source');
  });
});
