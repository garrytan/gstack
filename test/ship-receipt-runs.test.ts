/**
 * GSTA-258 L4 receipt attribution: a PR body keeps every /ship run's receipt (append-only runs block), and the receipt
 * schema carries K1's no_stop records for L5.
 */
import { describe, expect, test } from 'bun:test';
import { extractReceipt, orderReceipt, placeReceipt, readyTailLines, receiptRuns, RECEIPT_RUNS_KEPT, validateReceipt } from '../lib/ship-receipt';
import { EXIT, type ShipReceipt } from '../lib/headless-artifacts';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { cleanup, makeFixtureRepo, runBin } from './helpers/pregate-fixture';

const receipt = (head: string, loop: Partial<NonNullable<ShipReceipt['review_loop']>> = {}): ShipReceipt =>
  orderReceipt({ schema_version: 1, head, base: 'main', version: '1.94.1.0', review_loop: { passes: 1, blocking_found: 0, deferred: 0, ...loop } });

describe('receipt runs block', () => {
  test('a write over a different receipt keeps the old run, oldest first, after the current block in the Agent notes section', () => {
    let body = placeReceipt('## Summary\nprose\n', receipt('a'.repeat(40), { passes: 2, blocking_found: 3, fixed: 3 }));
    body = placeReceipt(body, receipt('b'.repeat(40)));
    body = placeReceipt(body, receipt('c'.repeat(40), { passes: 1 }));
    expect(extractReceipt(body).receipt!.head).toBe('c'.repeat(40));
    expect(receiptRuns(body).map(r => [r.head[0], r.review_loop?.blocking_found])).toEqual([['a', 3], ['b', 0]]);
    expect(body.indexOf('gstack-receipt-runs')).toBeGreaterThan(body.indexOf('<!-- gstack:agent-notes -->'));
    expect(body.indexOf('gstack-receipt-runs')).toBeGreaterThan(body.indexOf('```gstack-ship-receipt'));
    expect(body.indexOf('<!-- gstack:agent-notes -->')).toBeGreaterThan(body.indexOf('## Summary'));
    expect(body.match(/## Summary/g)!.length).toBe(1);
  });

  test('a fence inside a recorded field never closes the runs block (adversarial p-voices #1)', () => {
    const withReason = (head: string) => orderReceipt({ ...receipt(head), run: 'run \x60\x60\x60retry\x60\x60\x60 1' });
    let body = placeReceipt('## Summary\nprose\n', withReason('b'.repeat(40)));
    body = placeReceipt(body, withReason('c'.repeat(40)));
    body = placeReceipt(body, withReason('d'.repeat(40)));
    expect(receiptRuns(body).map(r => r.head[0])).toEqual(['b', 'c']);
    expect(body.startsWith('## Summary\nprose\n\n<!-- gstack:agent-notes -->\n')).toBe(true);
    expect(body.endsWith('```\n\n</details>\n')).toBe(true);
  });

  test('rewriting the same receipt adds no run, and the block keeps the newest RECEIPT_RUNS_KEPT', () => {
    const same = receipt('d'.repeat(40));
    expect(receiptRuns(placeReceipt(placeReceipt('', same), same))).toEqual([]);
    let body = '';
    for (let i = 0; i < RECEIPT_RUNS_KEPT + 5; i++) body = placeReceipt(body, receipt(i.toString(16).padStart(40, '0')));
    const runs = receiptRuns(body);
    expect(runs.length).toBe(RECEIPT_RUNS_KEPT);
    expect(runs.at(-1)!.head).toBe((RECEIPT_RUNS_KEPT + 3).toString(16).padStart(40, '0'));
  });

  test('retrying a write at the same head and run replaces the receipt in place without duplicating gstack-receipt-runs', () => {
    const h = 'a'.repeat(40);
    const prev = receipt('9'.repeat(40));
    const first = orderReceipt({ ...receipt(h, { passes: 1, blocking_found: 0, deferred: 0 }), run: 'ship-1', calls: 12, spend_usd: 4.1 });
    const retry = orderReceipt({ ...receipt(h, { passes: 1, blocking_found: 0, deferred: 1 }), run: 'ship-1', calls: 15, spend_usd: 4.6 });
    let body = placeReceipt('## Summary\nprose\n', prev);
    body = placeReceipt(body, first);
    body = placeReceipt(body, retry);
    expect(extractReceipt(body).receipt!.calls).toBe(15);
    expect(receiptRuns(body).map(r => r.head)).toEqual(['9'.repeat(40)]);
    const noRun1 = orderReceipt({ ...receipt(h), base: 'main', calls: 10, spend_usd: 2.0 });
    const noRunSame = orderReceipt({ ...receipt(h), base: 'main', calls: 10, spend_usd: 2.0 });
    const noRunSameBody = placeReceipt(placeReceipt('## Summary\nprose\n', noRun1), noRunSame);
    expect(receiptRuns(noRunSameBody)).toEqual([]);
    const noRun2 = orderReceipt({ ...receipt(h), base: 'release', calls: 13, spend_usd: 2.4 });
    const noRunDiffBody = placeReceipt(placeReceipt('## Summary\nprose\n', noRun1), noRun2);
    expect(extractReceipt(noRunDiffBody).receipt!.base).toBe('release');
    expect(receiptRuns(noRunDiffBody)).toHaveLength(1);
    const otherRun = orderReceipt({ ...receipt(h), run: 'ship-2', calls: 16 });
    const twoRuns = placeReceipt(body, otherRun);
    expect(receiptRuns(twoRuns).map(r => r.run)).toEqual([undefined, 'ship-1']);
    const otherHead = orderReceipt({ ...receipt('b'.repeat(40)), run: 'ship-1' });
    const twoHeads = placeReceipt(body, otherHead);
    expect(receiptRuns(twoHeads).map(r => r.head)).toEqual(['9'.repeat(40), h]);
  });

  test('gstack-ship-receipt write CLI is idempotent on retries at the same head and run', () => {
    const repo = makeFixtureRepo();
    try {
      const body = path.join(repo.root, 'body.md');
      fs.writeFileSync(body, '## Summary\n\nSmall fix.\n');
      const baseArgs = ['write', '--pr', '9', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--review-loop', '{"passes":1,"blocking_found":0,"deferred":0}', '--run', 'ship-retry', '--body', body];
      const w1 = runBin(repo, 'gstack-ship-receipt', [...baseArgs, '--calls', '10', '--spend-usd', '1.5']);
      expect(w1.status, w1.err).toBe(EXIT.ok);
      const w2 = runBin(repo, 'gstack-ship-receipt', [...baseArgs, '--calls', '12', '--spend-usd', '1.8']);
      expect(w2.status, w2.err).toBe(EXIT.ok);
      const after2 = fs.readFileSync(body, 'utf8');
      expect(extractReceipt(after2).receipt?.calls).toBe(12);
      expect(receiptRuns(after2)).toEqual([]);
      const w3 = runBin(repo, 'gstack-ship-receipt', [...baseArgs, '--calls', '12', '--spend-usd', '1.8']);
      expect(w3.status, w3.err).toBe(EXIT.ok);
      expect(fs.readFileSync(body, 'utf8')).toBe(after2);
    } finally { cleanup(repo); }
  }, 120_000);
});

describe('READY tail (E1: the ready output is the whole READY)', () => {
  const depth = (cls: 'docs' | 'code' | 'gate', risk?: Array<'money' | 'auth' | 'secret' | 'security' | 'data'>) =>
    ({ depth: 'full' as const, class: cls, runtime_lines: 10, rules: 'r', base: 'b', registry: null, gate_scan: { tagged: 0, head: 'h' }, reasons: [], ...(risk ? { risk } : {}) });
  test('the Attention section opens with the receipt risk class; no cross-family trail read is asked for (GST-3562 part 4)', () => {
    expect(readyTailLines({ ...receipt('f'.repeat(40)), review_depth: depth('gate') })[3]).toBe('risk class: gate');
    expect(readyTailLines({ ...receipt('f'.repeat(40)), review_depth: depth('gate') }, { trialMerges: ['TRIAL_MERGES: none share a file (3 open PRs checked)'] }).slice(1, 4)).toEqual(['TRIAL_MERGES: none share a file (3 open PRs checked)', 'Attention:', 'risk class: gate']);
    expect(readyTailLines({ ...receipt('f'.repeat(40)), review_depth: depth('code', ['money']) })[3]).toBe('risk class: money');
    expect(readyTailLines({ ...receipt('f'.repeat(40)), review_depth: depth('docs') })[3]).toBe('not a risk class');
  });
  test('the review loop line carries fixed, unrecorded and unbound from the receipt', () => {
    const lines = readyTailLines(receipt('f'.repeat(40), { passes: 2, blocking_found: 3, fixed: 2, unrecorded: 1, unbound: 1 }));
    expect(lines[0]).toBe('REVIEW_LOOP: passes=2 blocking_found=3 deferred=0 noted=0 fixed=2 unrecorded=1 unbound=1');
    expect(lines.slice(1, 3)).toEqual([expect.stringMatching(/^TRIAL_MERGES: /), 'Attention:']);
    expect(readyTailLines(undefined)[0]).toBe('REVIEW_LOOP: none in the receipt');
    expect(readyTailLines(receipt('f'.repeat(40)))[3]).toBe('risk class unknown: the receipt records no review_depth');
  });
});

describe('no_stop receipt field (K1)', () => {
  test('a record per routine stop validates; an unknown class or a missing field does not', () => {
    const ok = orderReceipt({ ...receipt('e'.repeat(40)), no_stop: [{ class: 'pregate-flake-rerun', reason: 'one rerun of test/x.test.ts at the same tree', evidence: 'run 41562764513' }] });
    expect(validateReceipt(ok)).toEqual([]);
    expect(Object.keys(ok).at(-1)).toBe('no_stop');
    expect(validateReceipt({ ...ok, no_stop: [{ class: 'merge-anyway', reason: 'x', evidence: 'y' }] } as any).length).toBeGreaterThan(0);
    expect(validateReceipt({ ...ok, no_stop: [{ class: 'stamp-only-carry', reason: 'x' }] } as any).length).toBeGreaterThan(0);
  });

  test('stamp-only-carry is no class any more (GST-2706), so a receipt that records one is invalid and its PR runs /ship again', () => {
    const ok = orderReceipt({ ...receipt('e'.repeat(40)), no_stop: [{ class: 'pregate-flake-rerun', reason: 'r', evidence: 'run 1' }] });
    expect(validateReceipt({ ...ok, no_stop: [{ class: 'stamp-only-carry', reason: 'restamp', evidence: 'commit abc' }] } as any)).not.toEqual([]);
  });

  // Value: protects=a branch whose ledger an older gstack wrote with stamp-only-carry can still write a receipt (p3/outside-voice#1);
  // fails_when=write passes the retired row through and the receipt is RECEIPT_INVALID on every /ship; why_new=the class was removed here;
  // seam=none (the real bin on a fixture repo); no_claim=the gh round trip
  test('write drops a retired ledger row from --no-stop, names it on stderr and keeps the current ones', () => {
    const repo = makeFixtureRepo();
    try {
      const ledger = path.join(repo.root, 'no-stop.json');
      fs.writeFileSync(ledger, JSON.stringify([{ class: 'stamp-only-carry', reason: 'restamp', evidence: 'commit abc' }, { class: 'pregate-flake-rerun', reason: 'r', evidence: 'run 1' }]));
      const body = path.join(repo.root, 'body.md');
      const w = runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '9', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--review-loop', '{"passes":1,"blocking_found":0,"deferred":0}', '--no-stop', `@${ledger}`, '--body', body]);
      expect([w.status, w.err], w.out).toEqual([EXIT.ok, expect.stringContaining('NO_STOP: dropped "stamp-only-carry"')]);
      expect(extractReceipt(fs.readFileSync(body, 'utf8')).receipt!.no_stop).toEqual([{ class: 'pregate-flake-rerun', reason: 'r', evidence: 'run 1' }]);
    } finally { cleanup(repo); }
  });

  // Value: protects=write leaves out a retired scoped-fix-check row as gstack-no-stop (checkNoStop) refuses one (#4829 notes);
  //   fails_when=the receipt records a scoped-fix-check no-stop; seam=none (the real bin on a fixture repo); no_claim=the gh round trip
  test('write drops a scoped-fix-check row from --no-stop, as gstack-no-stop refuses one', () => {
    const repo = makeFixtureRepo();
    try {
      const body = path.join(repo.root, 'body.md');
      const rows = JSON.stringify([{ class: 'scoped-fix-check', reason: 'r', evidence: 'commit abc' }, { class: 'pregate-flake-rerun', reason: 'r', evidence: 'run 1' }]);
      const w = runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '9', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--review-loop', '{"passes":1,"blocking_found":0,"deferred":0}', '--no-stop', rows, '--body', body]);
      expect([w.status, w.err], w.out).toEqual([EXIT.ok, expect.stringContaining('NO_STOP: dropped "scoped-fix-check"')]);
      expect(extractReceipt(fs.readFileSync(body, 'utf8')).receipt!.no_stop).toEqual([{ class: 'pregate-flake-rerun', reason: 'r', evidence: 'run 1' }]);
    } finally { cleanup(repo); }
  });
});
