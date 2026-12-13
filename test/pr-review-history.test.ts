/**
 * GST-2673: /ship counts review rounds per pull request, across every head and /ship run, from the receipt and the
 * receipt-runs history the PR body already keeps (docs/review-policy.md#rounds-per-pull-request).
 */
import { describe, expect, test } from 'bun:test';
import { abandonMarker, historyLine, placeRunEntry, prReviewHistory, reviewRoute, runStub, stopFrom, stopMarker, stopReviewLoop } from '../lib/pr-review-history';
import { mergeBodySections } from '../lib/gstack-post';
import { orderReceipt, placeReceipt, receiptRun, receiptRuns } from '../lib/ship-receipt';
import type { ShipReceipt } from '../lib/headless-artifacts';

const sha = (c: string) => c.repeat(40);
const loop = (l: Partial<NonNullable<ShipReceipt['review_loop']>>) => ({ passes: 1, blocking_found: 0, deferred: 0, ...l });
const receipt = (head: string, l: Partial<NonNullable<ShipReceipt['review_loop']>> = {}, extra: Partial<ShipReceipt> = {}): ShipReceipt =>
  orderReceipt({ schema_version: 1, head, base: 'main', version: '1.0.0.0', review_loop: loop(l), ...extra });
const carried = (r: ShipReceipt, head: string, reason: string): ShipReceipt =>
  orderReceipt({ ...r, head, carry: { from: r.carry?.from ?? r.head, reason, product_patch_id: 'x', changed_paths: [], merge_commits: 0, range_diff: '', covers: [], reruns: [] } });

describe('prReviewHistory', () => {
  test('a body with no receipt has no history', () => {
    expect(prReviewHistory('## Summary\nprose\n')).toMatchObject({ rounds: 0, full: 0, runs: 0, first_full: null, source: 'pr-body' });
  });

  test('rounds follow R51 (passes, never fix-checks) summed across /ship runs, not the largest run', () => {
    let body = placeReceipt('', receipt(sha('a'), { passes: 1, fix_checks: 1, rounds: 2 }, { run: 'r1' }));
    body = placeReceipt(body, receipt(sha('b'), { passes: 1, fix_checks: 1, rounds: 2 }, { run: 'r2' }));
    const h = prReviewHistory(body);
    expect(h).toMatchObject({ runs: 2, rounds: 2, full: 2, fix_checks: 2, first_full: sha('a'), last_full: sha('b') });
  });

  test('a scoped pass 2 is a round but not a full round', () => {
    const h = prReviewHistory(placeReceipt('', receipt(sha('a'), { passes: 2, scoped: 1, rounds: 2 })));
    expect(h).toMatchObject({ rounds: 2, full: 1, scoped: 1 });
  });

  test('a carried receipt repeats its run\'s loop and adds no round; a re-check carry counts as a re-check', () => {
    const r1 = receipt(sha('a'), { passes: 1, rounds: 1 }, { run: 'r1' });
    let body = placeReceipt('', r1);
    const c1 = carried(r1, sha('b'), 'scoped re-check by anthropic/claude-opus-5-5 (range-diff 40 lines)');
    body = placeReceipt(body, c1);
    body = placeReceipt(body, carried(c1, sha('c'), 'test-only change'));
    expect(receiptRuns(body).map(r => r.carry_kind ?? 'run')).toEqual(['run', 'recheck']);
    expect(prReviewHistory(body)).toMatchObject({ rounds: 1, full: 1, rechecks: 1, runs: 1, heads: 3 });
  });

  test('the same run written twice at one head counts once; a run id reused at another head counts again (gstack-evals#406)', () => {
    let body = placeReceipt('', receipt(sha('a'), { passes: 1, rounds: 1 }, { run: 'r1' }));
    body = placeReceipt(body, receipt(sha('a'), { passes: 1, rounds: 1, deferred: 1 }, { run: 'r1' }));
    expect(prReviewHistory(body)).toMatchObject({ rounds: 1, runs: 1 });
    body = placeReceipt(body, receipt(sha('b'), { passes: 1, rounds: 1 }, { run: 'r1' }));
    expect(prReviewHistory(body)).toMatchObject({ rounds: 2, runs: 2 });
  });

  test('a started stub counts its rounds so far until its run writes a receipt, which replaces it', () => {
    let body = placeReceipt('', receipt(sha('a'), { passes: 1, rounds: 1 }, { run: 'r1' }));
    body = placeRunEntry(body, { head: sha('b'), run: 'r2', status: 'started', review_loop: loop({ passes: 1, rounds: 1 }) });
    expect(prReviewHistory(body)).toMatchObject({ rounds: 2, stubs: 1 });
    body = placeRunEntry(body, { head: sha('b'), run: 'r2', status: 'started', review_loop: loop({ passes: 1, fix_checks: 1, rounds: 2 }) });
    expect(receiptRuns(body).filter(r => r.status === 'started').length).toBe(1);
    expect(prReviewHistory(body).rounds).toBe(2);
    body = placeReceipt(body, receipt(sha('c'), { passes: 1, fix_checks: 1, rounds: 2 }, { run: 'r2' }));
    expect(receiptRuns(body).some(r => r.status === 'started')).toBe(false);
    expect(prReviewHistory(body)).toMatchObject({ rounds: 2, stubs: 0, runs: 2 });
  });

  test('a voided stub (an infrastructure failure) counts nothing', () => {
    let body = placeReceipt('', receipt(sha('a'), { passes: 1, rounds: 1 }, { run: 'r1' }));
    body = placeRunEntry(body, { head: sha('b'), run: 'r2', status: 'voided', review_loop: loop({ passes: 1, rounds: 1 }) });
    expect(prReviewHistory(body).rounds).toBe(1);
  });

  test('a receipt written without a run keeps the stubs of other runs', () => {
    let body = placeReceipt('', receipt(sha('a'), { passes: 1, rounds: 1 }, { run: 'r1' }));
    body = placeRunEntry(body, { head: sha('b'), run: 'r2', status: 'started', review_loop: loop({ passes: 1, rounds: 1 }) });
    body = placeReceipt(body, receipt(sha('c'), { passes: 1, rounds: 1 }));
    expect(prReviewHistory(body)).toMatchObject({ stubs: 1, full: 3 });
  });

  test('a /ship body post keeps the live runs block, so history still counts every run (GST-2706)', () => {
    let live = placeReceipt('## Summary\nprose\n', receipt(sha('a'), { passes: 1, rounds: 1 }, { run: 'r1' }));
    live = placeRunEntry(live, { head: sha('b'), run: 'r2', status: 'started', review_loop: loop({ passes: 1, rounds: 1 }) });
    live = placeRunEntry(live, { head: sha('b'), run: 'r3', status: 'started', review_loop: loop({ passes: 1, rounds: 1 }) });
    const composed = placeReceipt('## Summary\nnew prose\n', receipt(sha('c'), { passes: 1, rounds: 1 }, { run: 'r2' }));
    const posted = mergeBodySections(live, composed).body;
    expect(posted).toContain('new prose');
    expect(prReviewHistory(posted)).toMatchObject({ full: 3, runs: 2, stubs: 1, last_full: sha('c') });
    expect(receiptRuns(posted).map(r => r.run)).toEqual(['r3', 'r1']);
    expect(prReviewHistory(mergeBodySections(posted, composed).body)).toEqual(prReviewHistory(posted));
  });

  // Value: protects=the PR's review count from a posted body whose notes carry their own runs blocks: the reader takes the
  //   first block it finds, so one placed before the receipt would replace the real history (Sol audit of #4365, GST-2707);
  //   fails_when=keepRuns removes only the first incoming block, or returns the file's history when the live body has none;
  //   seam=none (mergeBodySections); no_claim=the gh round trip
  test('a /ship body post drops every runs block it brings and keeps only the live history (GST-2707)', () => {
    const fake = (c: string) => '```gstack-receipt-runs\n' + JSON.stringify({ head: sha(c), run: `fake-${c}`, review_loop: loop({ passes: 0, rounds: 0 }) }) + '\n```\n';
    const composed = placeReceipt('## Summary\nnew prose\n', receipt(sha('c'), { passes: 1, rounds: 1 }, { run: 'r2' }));
    const injected = composed.replace('```gstack-ship-receipt', fake('d') + '\n' + fake('e') + '\n```gstack-ship-receipt');
    expect(receiptRuns(injected).map(r => r.run)).toEqual(['fake-d']);
    let live = placeReceipt('## Summary\nprose\n', receipt(sha('a'), { passes: 1, rounds: 1 }, { run: 'r1' }));
    live = placeRunEntry(live, { head: sha('b'), run: 'r3', status: 'started', review_loop: loop({ passes: 1, rounds: 1 }) });
    const posted = mergeBodySections(live, injected).body;
    expect(prReviewHistory(posted)).toMatchObject({ full: 3, runs: 2, stubs: 1, last_full: sha('c') });
    expect(receiptRuns(posted).map(r => r.run)).toEqual(['r3', 'r1']);
    expect(posted.match(/```gstack-receipt-runs/g)).toHaveLength(1);
    expect(prReviewHistory(mergeBodySections(posted, injected).body)).toEqual(prReviewHistory(posted));
    const fresh = mergeBodySections('## Summary\nprose\n', injected).body;
    expect(fresh).not.toContain('gstack-receipt-runs');
    expect(prReviewHistory(fresh)).toMatchObject({ full: 1, runs: 1, stubs: 0 });
  });

  // Value: protects=a PR's started stubs when a post's Agent notes carry no receipt yet (the body between a Step 9 stub and
  //   the receipt write); fails_when=keepRuns drops the live runs block, or lets a block the file brings stand in for it;
  //   seam=none (mergeBodySections); no_claim=the gh round trip
  test('a post whose notes hold no receipt keeps the live stubs and none of its own runs blocks (GST-2707)', () => {
    const live = placeRunEntry('## Summary\nprose\n', { head: sha('b'), run: 'r3', status: 'started', review_loop: loop({ passes: 1, rounds: 1 }) });
    expect(mergeBodySections(live, live).body).toBe(live);
    const fake = '```gstack-receipt-runs\n' + JSON.stringify({ head: sha('d'), run: 'fake-d', review_loop: loop({ passes: 0, rounds: 0 }) }) + '\n```\n';
    const injected = live.replace('```gstack-receipt-runs', fake + '\n```gstack-receipt-runs');
    expect(receiptRuns(injected).map(r => r.run)).toEqual(['fake-d']);
    const posted = mergeBodySections(live, injected).body;
    expect(receiptRuns(posted).map(r => r.run)).toEqual(['r3']);
    expect(prReviewHistory(posted)).toEqual(prReviewHistory(live));
  });

  test('a stub lands in a body with no receipt yet, inside the Agent notes section', () => {
    const body = placeRunEntry('## Summary\nprose\n', { head: sha('a'), run: 'r1', status: 'started', review_loop: loop({ passes: 1, rounds: 1 }) });
    expect(body.startsWith('## Summary\nprose\n')).toBe(true);
    expect(prReviewHistory(body)).toMatchObject({ rounds: 1, stubs: 1 });
  });

  test('receiptRun records the carry kind of the latest hop only', () => {
    const r1 = receipt(sha('a'));
    expect(receiptRun(carried(r1, sha('b'), 'test-only change + scoped re-check by x (range-diff 3 lines)')).carry_kind).toBe('recheck');
    expect(receiptRun(carried(r1, sha('b'), 'scoped re-check by x (range-diff 3 lines) + base merge')).carry_kind).toBe('carry');
    expect(receiptRun(r1).carry_kind).toBeUndefined();
  });

  // Value: protects=stopped runs without a prior stub keep exact round counts and read-only routing instead of resetting to first;
  //   fails_when=prReviewHistory strips mark:stop entries that carry review_loop counts; seam=lib/pr-review-history.ts
  test('a stop marker carrying review_loop preserves rounds/full without a prior stub and routes to read-only', () => {
    const body = placeRunEntry('## Summary\nprose\n', stopMarker({
      head: sha('b'),
      tree: sha('1'),
      run: 'r1',
      at: '2026-12-13T00:00:00Z',
      review_loop: loop({ passes: 3, blocking_found: 1, deferred: 0, fixed: 2, rounds: 3 }),
    }));
    const h = prReviewHistory(body);
    expect(h).toMatchObject({ rounds: 3, full: 3, scoped: 0, fix_checks: 0, runs: 0, stubs: 1, heads: 1, first_full: sha('b'), last_full: sha('b') });
    expect(reviewRoute(h).route).toBe('read-only');

    const scopedBody = placeRunEntry('## Summary\nprose\n', stopMarker({
      head: sha('c'),
      tree: sha('2'),
      run: 'r2',
      at: '2026-12-13T00:00:00Z',
      review_loop: loop({ passes: 2, scoped: 1, fix_checks: 1, rounds: 2 }),
    }));
    expect(prReviewHistory(scopedBody)).toMatchObject({ rounds: 2, full: 1, scoped: 1, fix_checks: 1, runs: 0, stubs: 1 });
  });

  // Value: protects=same-run started stub + stop marker never double-count across same head, later head, or path-vs-basename run ids;
  //   fails_when=stub and stop for the same run both add their rounds; seam=lib/pr-review-history.ts
  test('stub + stop on the same run coalesces without double-counting', () => {
    const stopSame = stopMarker({ head: sha('b'), tree: sha('1'), run: 'r1', at: '2026-12-13T00:01:00Z', review_loop: loop({ passes: 2, rounds: 2 }) });
    const sameHead = [
      runStub({ head: sha('b'), run: 'r1', status: 'started', loop: loop({ passes: 2, rounds: 2 }) }),
      stopSame,
    ].reduce((b, e) => placeRunEntry(b, e), '## Summary\nprose\n');
    expect(prReviewHistory(sameHead)).toMatchObject({ rounds: 2, full: 2, stubs: 1, runs: 0 });
    expect(reviewRoute(prReviewHistory(sameHead)).route).toBe('read-only');

    // Stub written at head A after pass 1, then stop written at head B after pass 2 for the same run.
    const acrossHeads = [
      runStub({ head: sha('a'), run: '/home/user/.capy/work/r1', status: 'started', loop: loop({ passes: 1, rounds: 1 }) }),
      stopSame,
    ].reduce((b, e) => placeRunEntry(b, e), '## Summary\nprose\n');
    expect(prReviewHistory(acrossHeads)).toMatchObject({ rounds: 2, full: 2, stubs: 1, runs: 0, first_full: sha('b'), last_full: sha('b') });

    // Legacy stop marker without review_loop never wipes out an earlier started stub on the same run.
    const legacyStopAfterStub = [
      runStub({ head: sha('b'), run: 'r1', status: 'started', loop: loop({ passes: 2, rounds: 2 }) }),
      stopMarker({ head: sha('b'), tree: sha('1'), run: 'r1', at: '2026-12-13T00:01:00Z' }),
    ].reduce((b, e) => placeRunEntry(b, e), '## Summary\nprose\n');
    expect(prReviewHistory(legacyStopAfterStub)).toMatchObject({ rounds: 2, full: 2, stubs: 1, runs: 0 });

    // Duplicate stop markers on the same run count once.
    const dupStops = [
      stopMarker({ head: sha('b'), tree: sha('1'), run: 'r1', at: '2026-12-13T00:01:00Z', review_loop: loop({ passes: 2, rounds: 2 }) }),
      stopMarker({ head: sha('b'), tree: sha('1'), run: 'r1', at: '2026-12-13T00:02:00Z', review_loop: loop({ passes: 2, rounds: 2 }) }),
    ].reduce((b, e) => placeRunEntry(b, e), '## Summary\nprose\n');
    expect(prReviewHistory(dupStops)).toMatchObject({ rounds: 2, full: 2, stubs: 1, runs: 0 });

    // A later stop with fewer rounds never drops an earlier stub's higher round count.
    const lowerStop = [
      runStub({ head: sha('b'), run: 'r1', status: 'started', loop: loop({ passes: 2, rounds: 2 }) }),
      stopMarker({ head: sha('b'), tree: sha('1'), run: 'r1', at: '2026-12-13T00:02:00Z', review_loop: loop({ passes: 1, rounds: 1 }) }),
    ].reduce((b, e) => placeRunEntry(b, e), '## Summary\nprose\n');
    expect(prReviewHistory(lowerStop)).toMatchObject({ rounds: 2, full: 2, stubs: 1, runs: 0 });
  });

  // Value: protects=0-round pre-review stops and legacy stops stay at 0 rounds / first route;
  //   fails_when=stop without passes inflates rounds or stubs; seam=lib/pr-review-history.ts
  test('0-round pre-review stop and legacy stop stay at 0 rounds and first route', () => {
    const zeroLoop = placeRunEntry('## Summary\nprose\n', stopMarker({
      head: sha('a'),
      tree: sha('1'),
      run: 'r0',
      at: '2026-12-13T00:00:00Z',
      review_loop: loop({ passes: 0, blocking_found: 1, deferred: 0, rounds: 0 }),
    }));
    expect(prReviewHistory(zeroLoop)).toMatchObject({ rounds: 0, full: 0, scoped: 0, fix_checks: 0, runs: 0, stubs: 0, heads: 0, first_full: null, last_full: null });
    expect(reviewRoute(prReviewHistory(zeroLoop)).route).toBe('first');

    const legacy = placeRunEntry('## Summary\nprose\n', stopMarker({ head: sha('a'), tree: sha('1'), run: 'r-old', at: '2026-12-13T00:00:00Z' }));
    expect(prReviewHistory(legacy)).toMatchObject({ rounds: 0, full: 0, runs: 0, stubs: 0, heads: 0 });
    expect(reviewRoute(prReviewHistory(legacy)).route).toBe('first');

    // Malformed hand-edited non-integer or negative review_loop values never produce NaN or negative counts.
    const malformed = placeRunEntry('## Summary\nprose\n', stopMarker({
      head: sha('a'),
      tree: sha('1'),
      run: 'r-bad',
      at: '2026-12-13T00:00:00Z',
      review_loop: { passes: -2 as any, blocking_found: 0, deferred: 0, scoped: '1' as any },
    }));
    expect(prReviewHistory(malformed)).toMatchObject({ rounds: 0, full: 0, scoped: 0, runs: 0, stubs: 0 });
  });

  // Value: protects=a new run writing a receipt preserves earlier stopped rounds while same-run receipt or void replaces them;
  //   fails_when=placeReceipt/mergeBodySections drops stopped rounds or double-counts same-run completion; seam=lib/pr-review-history.ts, lib/ship-receipt.ts, lib/gstack-post.ts
  test('new run receipt preserves stopped rounds, same-run receipt supersedes stop, void keeps bound stop, abandon keeps stop', () => {
    const stopped = placeRunEntry('## Summary\nprose\n', stopMarker({
      head: sha('a'),
      tree: sha('1'),
      run: 'r1',
      at: '2026-12-13T00:00:00Z',
      review_loop: loop({ passes: 2, rounds: 2 }),
    }));

    // Subsequent new run writes a receipt: stopped rounds are preserved alongside the new receipt.
    const withNewRun = placeReceipt(stopped, receipt(sha('b'), { passes: 1, rounds: 1 }, { run: 'r2' }));
    expect(prReviewHistory(withNewRun)).toMatchObject({ rounds: 3, full: 3, runs: 1, stubs: 1, heads: 2, first_full: sha('a'), last_full: sha('b') });
    expect(reviewRoute(prReviewHistory(withNewRun)).route).toBe('read-only');

    // Publishing a fresh body via mergeBodySections also preserves the live stopped run's rounds.
    const freshBody = placeReceipt('## Summary\nupdated\n', receipt(sha('b'), { passes: 1, rounds: 1 }, { run: 'r2' }));
    const merged = mergeBodySections(stopped, freshBody).body;
    expect(prReviewHistory(merged)).toMatchObject({ rounds: 3, full: 3, runs: 1, stubs: 1, first_full: sha('a'), last_full: sha('b') });

    // Same run completing with a receipt after stop counts once (receipt supersedes stop).
    const resumedSameRun = placeReceipt(stopped, receipt(sha('a'), { passes: 2, rounds: 2 }, { run: 'r1' }));
    expect(prReviewHistory(resumedSameRun)).toMatchObject({ rounds: 2, full: 2, runs: 1, stubs: 0, heads: 1 });

    // Abandoning a stopped run preserves the rounds it already consumed.
    const abandoned = placeRunEntry(stopped, abandonMarker({ head: sha('a'), run: 'r1', by: 'Captain', reason: 'parked' }));
    expect(prReviewHistory(abandoned)).toMatchObject({ rounds: 2, full: 2, runs: 0, stubs: 1 });

    // A voided stub clears only started stubs, never erasing a bound stop record (so stops never resurrect later).
    const voidedAfterStop = placeRunEntry(stopped, runStub({ head: sha('a'), run: 'r1', status: 'voided', loop: loop({ passes: 2, rounds: 2 }) }));
    expect(prReviewHistory(voidedAfterStop)).toMatchObject({ rounds: 2, full: 2, runs: 0, stubs: 1 });

    // Reusing the same run id at a different head after a stop keeps the earlier stopped rounds.
    const reusedReceipt = placeReceipt(stopped, receipt(sha('b'), { passes: 1, rounds: 1 }, { run: 'r1' }));
    expect(prReviewHistory(reusedReceipt)).toMatchObject({ rounds: 3, full: 3, runs: 1, stubs: 1, heads: 2, first_full: sha('a'), last_full: sha('b') });
    expect(reviewRoute(prReviewHistory(reusedReceipt)).route).toBe('read-only');

    const reusedStub = placeRunEntry(stopped, runStub({ head: sha('b'), run: 'r1', status: 'started', loop: loop({ passes: 1, rounds: 1 }) }));
    expect(prReviewHistory(reusedStub)).toMatchObject({ rounds: 3, full: 3, runs: 0, stubs: 2, heads: 2 });

    const reusedStop = placeRunEntry(stopped, stopMarker({ head: sha('b'), tree: sha('2'), run: 'r1', at: '2026-12-13T00:05:00Z', review_loop: loop({ passes: 1, rounds: 1 }) }));
    expect(prReviewHistory(reusedStop)).toMatchObject({ rounds: 3, full: 3, runs: 0, stubs: 2, heads: 2 });

    // Voiding a later reused-id stub at head B clears only head B's stub, keeping the stopped run at head A.
    const reusedVoided = placeRunEntry(reusedStub, runStub({ head: sha('b'), run: 'r1', status: 'voided', loop: loop({ passes: 1, rounds: 1 }) }));
    expect(prReviewHistory(reusedVoided)).toMatchObject({ rounds: 2, full: 2, runs: 0, stubs: 1 });

    // A prior receipt at head A never erases a newer stub reusing run r1 at head B (entries() places current receipt last).
    const priorReceiptThenStub = placeRunEntry(
      placeReceipt('## Summary\nprose\n', receipt(sha('a'), { passes: 1, rounds: 1 }, { run: 'r1' })),
      runStub({ head: sha('b'), run: 'r1', status: 'started', loop: loop({ passes: 1, rounds: 1 }) }),
    );
    expect(prReviewHistory(priorReceiptThenStub)).toMatchObject({ rounds: 2, full: 2, runs: 1, stubs: 1, heads: 2 });
    expect(reviewRoute(prReviewHistory(priorReceiptThenStub)).route).toBe('read-only');

    // Stop -> void -> replacement stop at the same run and head counts the replacement once, not twice.
    const voidThenRestop = placeRunEntry(
      placeRunEntry(
        placeRunEntry('## Summary\nprose\n', stopMarker({ head: sha('a'), tree: sha('1'), run: 'r1', at: '2026-12-13T00:00:00Z', review_loop: loop({ passes: 1, rounds: 1 }) })),
        runStub({ head: sha('a'), run: 'r1', status: 'voided', loop: loop({ passes: 1, rounds: 1 }) }),
      ),
      stopMarker({ head: sha('a'), tree: sha('1'), run: 'r1', at: '2026-12-13T00:01:00Z', review_loop: loop({ passes: 1, rounds: 1 }) }),
    );
    expect(prReviewHistory(voidThenRestop)).toMatchObject({ rounds: 1, full: 1, runs: 0, stubs: 1, heads: 1 });
    expect(reviewRoute(prReviewHistory(voidThenRestop)).route).toBe('final');
  });

  // Value: protects=stopFrom and stopReviewLoop apply the same rowTime (review_binding.started_at over timestamp) boundary;
  //   fails_when=stopFrom selects a different row than stopReviewLoop when timestamp and started_at straddle --since; seam=lib/pr-review-history.ts
  test('stopFrom and stopReviewLoop share the review_binding.started_at boundary', () => {
    const since = '2026-12-13T01:00:00Z';
    const rows = [
      { skill: 'review', via: 'ship', pass: 1, timestamp: '2026-12-13T01:05:00Z', commit_full: sha('a'), tree: sha('1'), wtree: sha('1'), completed: true, review_binding: { state: 'verified', started_at: '2026-12-13T01:05:00Z', start_wtree: sha('1'), end_wtree: sha('1') }, findings: [] },
      { skill: 'review', via: 'ship', pass: 2, timestamp: '2026-12-13', commit_full: sha('b'), tree: sha('2'), wtree: sha('2'), completed: true, review_binding: { state: 'verified', started_at: '2026-12-13T01:10:00Z', start_wtree: sha('2'), end_wtree: sha('2') }, findings: [] },
    ];
    const found = stopFrom(rows, since, { treeOf: c => (c === sha('a') ? sha('1') : sha('2')), onHead: () => true });
    expect(found).toEqual({ ok: true, head: sha('b'), tree: sha('2') });
    expect(stopReviewLoop(rows, since)).toMatchObject({ passes: 2, rounds: 2, blocking_found: 0, deferred: 0 });
    const unclassified = {
      ...rows[0]!,
      pass: 3,
      findings: [
        { fingerprint: 'a.ts:1:p0', severity: 'P0', action: 'open' },
        { fingerprint: 'a.ts:2:crit-no', severity: 'CRITICAL', stated: { blocks: 'no' }, action: 'noted' },
        { fingerprint: 'a.ts:3:classified-false', severity: 'CRITICAL', blocking: false, action: 'noted' },
        { fingerprint: 'a.ts:3:classified-false', severity: 'CRITICAL', action: 'noted' },
      ],
    };
    expect(stopReviewLoop([unclassified], since)).toMatchObject({ passes: 1, rounds: 1, blocking_found: 1, noted: 2 });
  });
});

describe('route (F1: the merge head gets a full review; a re-check is advice only)', () => {
  test('no prior full round: the first full round, as today', () => {
    expect(reviewRoute({ full: 0 })).toMatchObject({ route: 'first' });
  });

  test('after one full round a new head gets a fresh full review, its last before merge, never the re-check', () => {
    expect(reviewRoute({ full: 1 })).toMatchObject({ route: 'final', reason: expect.stringContaining('round 2 of 2') });
  });

  test('at the cap a new head gets one read-only full review', () => {
    expect(reviewRoute({ full: 2 })).toMatchObject({ route: 'read-only', reason: expect.stringContaining('no fix round') });
    expect(reviewRoute({ full: 3 }).route).toBe('read-only');
  });

  test('a re-check carry from an old receipt adds no full round, so it never moves the route', () => {
    const r1 = receipt(sha('a'), { passes: 1, rounds: 1 }, { run: 'r1' });
    const body = placeReceipt(placeReceipt('', r1), carried(r1, sha('b'), 'scoped re-check by x (range-diff 3 lines)'));
    expect(reviewRoute(prReviewHistory(body)).route).toBe('final');
  });

  test('the history line carries no drift or re-check-blocker fields', () => {
    const line = historyLine('7', prReviewHistory(placeReceipt('', receipt(sha('a'), { passes: 1, rounds: 1 }))));
    expect(line).toStartWith('PR_REVIEW_HISTORY: pr=#7 rounds=1 cap=2 full=1 ');
    expect(line).toContain(' uncounted=0 ');
    expect(line).not.toMatch(/drift|recheck_blocked/);
  });
});

describe('fail-closed hold on uncounted or malformed review history', () => {
  const withoutLoop = (head: string, extra: Partial<ShipReceipt> = {}): ShipReceipt =>
    orderReceipt({ schema_version: 1, head, base: 'main', version: '1.0.0.0', ...extra });
  const depth = (d: 'platform' | 'full' | 'light') =>
    ({ depth: d, class: d === 'platform' ? 'docs' as const : 'gate' as const, runtime_lines: 10, rules: 'r', base: 'b', registry: null, gate_scan: { tagged: 0, head: 'h' }, reasons: [] });

  test('a non-platform, non-base_red receipt missing review_loop holds instead of resetting to first', () => {
    const currentMissing = placeReceipt('## Summary\nprose\n', withoutLoop(sha('a'), { run: 'r1', review_depth: depth('full') }));
    const hCurrent = prReviewHistory(currentMissing);
    expect(hCurrent).toMatchObject({ rounds: 0, full: 0, runs: 0, uncounted: 1, malformed: 0 });
    expect(reviewRoute(hCurrent).route).toBe('held');
    expect(historyLine('11', hCurrent)).toContain('uncounted=1');

    const archivedMissing = placeReceipt(currentMissing, receipt(sha('b'), { passes: 1, rounds: 1 }, { run: 'r2' }));
    const hArchived = prReviewHistory(archivedMissing);
    expect(hArchived).toMatchObject({ rounds: 1, full: 1, runs: 1, uncounted: 1, malformed: 0 });
    expect(reviewRoute(hArchived).route).toBe('held');
  });

  test('invalid review_loop values on a receipt fail closed as uncounted', () => {
    const badLoop = placeReceipt('## Summary\nprose\n', orderReceipt({
      schema_version: 1, head: sha('a'), base: 'main', version: '1.0.0.0', run: 'r1',
      review_loop: { passes: -1 as any, blocking_found: 0, deferred: 0 },
    }));
    expect(prReviewHistory(badLoop)).toMatchObject({ rounds: 0, uncounted: 1, malformed: 0 });
    expect(reviewRoute(prReviewHistory(badLoop)).route).toBe('held');

    const badScoped = placeReceipt('## Summary\nprose\n', orderReceipt({
      schema_version: 1, head: sha('b'), base: 'main', version: '1.0.0.0', run: 'r2',
      review_loop: { passes: 1, scoped: '1' as any, blocking_found: 0, deferred: 0 },
    }));
    expect(prReviewHistory(badScoped)).toMatchObject({ rounds: 0, uncounted: 1, malformed: 0 });
    expect(reviewRoute(prReviewHistory(badScoped)).route).toBe('held');
  });

  test('platform and base_red receipts without review_loop stay exempt from uncounted hold', () => {
    const platformBody = placeReceipt('## Summary\nprose\n', withoutLoop(sha('a'), { run: 'r-plat', review_depth: depth('platform') }));
    expect(prReviewHistory(platformBody)).toMatchObject({ rounds: 0, full: 0, uncounted: 0, malformed: 0 });
    expect(reviewRoute(prReviewHistory(platformBody)).route).toBe('first');

    const baseRedMeta = { base: sha('9'), lane: 'free', cases: ['test/x.test.ts'], files: ['test/x.test.ts'], expires_at: '2026-12-31T00:00:00Z' };
    const baseRedCurrent = placeReceipt('## Summary\nprose\n', withoutLoop(sha('b'), { run: 'r-red', base_red: baseRedMeta, review_depth: depth('full') }));
    expect(prReviewHistory(baseRedCurrent)).toMatchObject({ rounds: 0, full: 0, uncounted: 0, malformed: 0 });
    expect(reviewRoute(prReviewHistory(baseRedCurrent)).route).toBe('first');

    const baseRedArchived = placeReceipt(baseRedCurrent, receipt(sha('c'), { passes: 1, rounds: 1 }, { run: 'r2' }));
    expect(receiptRuns(baseRedArchived)[0]?.base_red).toBe(true);
    expect(prReviewHistory(baseRedArchived)).toMatchObject({ rounds: 1, full: 1, runs: 1, uncounted: 0, malformed: 0 });
    expect(reviewRoute(prReviewHistory(baseRedArchived)).route).toBe('final');

    const spoofedBaseRed = placeReceipt('## Summary\nprose\n', withoutLoop(sha('d'), { run: 'r-spoof', base_red: {} as any }));
    expect(prReviewHistory(spoofedBaseRed)).toMatchObject({ rounds: 0, uncounted: 1, malformed: 0 });
    expect(reviewRoute(prReviewHistory(spoofedBaseRed)).route).toBe('held');
  });

  test('malformed receipt JSON, missing head, malformed runs lines, and unclosed fences hold fail-closed', () => {
    const brokenReceipt = '## Summary\n\n<!-- gstack:agent-notes -->\n<details>\n<summary>Agent notes</summary>\n\n```gstack-ship-receipt\n{broken\n```\n\n</details>\n';
    expect(prReviewHistory(brokenReceipt)).toMatchObject({ uncounted: 1, malformed: 1 });
    expect(reviewRoute(prReviewHistory(brokenReceipt)).route).toBe('held');

    const noHeadReceipt = '## Summary\n\n```gstack-ship-receipt\n{"schema_version":1}\n```\n';
    expect(prReviewHistory(noHeadReceipt)).toMatchObject({ uncounted: 1, malformed: 1 });
    expect(reviewRoute(prReviewHistory(noHeadReceipt)).route).toBe('held');

    const unclosedReceipt = '## Summary\n\n```gstack-ship-receipt\n{"schema_version":1,"head":"' + sha('a') + '"}\n';
    expect(prReviewHistory(unclosedReceipt)).toMatchObject({ uncounted: 1, malformed: 1 });
    expect(reviewRoute(prReviewHistory(unclosedReceipt)).route).toBe('held');

    const withBrokenRuns = '## Summary\n\n```gstack-ship-receipt\n' + JSON.stringify(receipt(sha('a'), { passes: 1, rounds: 1 }, { run: 'r1' })) + '\n```\n\n```gstack-receipt-runs\n{bad-json\n{"missing":"head"}\n```\n';
    expect(prReviewHistory(withBrokenRuns)).toMatchObject({ rounds: 1, runs: 1, uncounted: 2, malformed: 2 });
    expect(reviewRoute(prReviewHistory(withBrokenRuns)).route).toBe('held');

    const unclosedRuns = '## Summary\n\n```gstack-ship-receipt\n' + JSON.stringify(receipt(sha('a'), { passes: 1, rounds: 1 }, { run: 'r1' })) + '\n```\n\n```gstack-receipt-runs\n' + JSON.stringify({ head: sha('b'), run: 'r0' }) + '\n';
    expect(prReviewHistory(unclosedRuns)).toMatchObject({ rounds: 1, runs: 1, uncounted: 1, malformed: 1 });
    expect(reviewRoute(prReviewHistory(unclosedRuns)).route).toBe('held');
  });

  test('same run@head anti-shadowing preserves countable rounds and never self-clears uncounted history', () => {
    const stubThenMissing = '## Summary\n\n```gstack-ship-receipt\n'
      + JSON.stringify(withoutLoop(sha('a'), { run: 'r1', review_depth: depth('full') }))
      + '\n```\n\n```gstack-receipt-runs\n'
      + JSON.stringify(runStub({ head: sha('a'), run: 'r1', status: 'started', loop: loop({ passes: 2, rounds: 2 }) }))
      + '\n```\n';
    expect(prReviewHistory(stubThenMissing)).toMatchObject({ rounds: 2, full: 2, stubs: 1, uncounted: 1 });
    expect(reviewRoute(prReviewHistory(stubThenMissing)).route).toBe('held');

    const missingThenCounted = placeReceipt(
      placeReceipt('## Summary\n', withoutLoop(sha('a'), { run: 'r1', review_depth: depth('full') })),
      receipt(sha('a'), { passes: 1, rounds: 1 }, { run: 'r1', review_depth: depth('full') }),
    );
    expect(receiptRuns(missingThenCounted)).toHaveLength(1);
    expect(prReviewHistory(missingThenCounted)).toMatchObject({ rounds: 1, full: 1, runs: 1, uncounted: 1 });
    expect(reviewRoute(prReviewHistory(missingThenCounted)).route).toBe('held');

    const countedThenPlatform = placeReceipt(
      placeReceipt('## Summary\n', receipt(sha('a'), { passes: 2, rounds: 2 }, { run: 'r1', review_depth: depth('full') })),
      withoutLoop(sha('a'), { run: 'r1', review_depth: depth('platform') }),
    );
    expect(prReviewHistory(countedThenPlatform)).toMatchObject({ rounds: 2, full: 2, runs: 1, uncounted: 0 });
    expect(reviewRoute(prReviewHistory(countedThenPlatform)).route).toBe('read-only');

    const stubNoLoop = placeRunEntry('## Summary\n', { head: sha('a'), run: 'r1', status: 'started' });
    expect(prReviewHistory(stubNoLoop)).toMatchObject({ rounds: 0, stubs: 1, uncounted: 1 });
    expect(reviewRoute(prReviewHistory(stubNoLoop)).route).toBe('held');
    const stubSuperseded = placeReceipt(stubNoLoop, receipt(sha('a'), { passes: 1, rounds: 1 }, { run: 'r1' }));
    expect(prReviewHistory(stubSuperseded)).toMatchObject({ rounds: 1, stubs: 0, runs: 1, uncounted: 0 });
    expect(reviewRoute(prReviewHistory(stubSuperseded)).route).toBe('final');
  });

  test('orphaned carries missing review_loop hold fail-closed, while carries of a present platform receipt stay exempt', () => {
    const orphanCarry = placeReceipt('## Summary\n', carried(withoutLoop(sha('a'), { run: 'r1', review_depth: depth('full') }), sha('b'), 'test-only change'));
    expect(prReviewHistory(orphanCarry)).toMatchObject({ rounds: 0, uncounted: 1, malformed: 0 });
    expect(reviewRoute(prReviewHistory(orphanCarry)).route).toBe('held');

    const orphanRecheck = placeReceipt('## Summary\n', carried(withoutLoop(sha('a'), { run: 'r1' }), sha('b'), 'scoped re-check by reviewer (range-diff 5 lines)'));
    expect(prReviewHistory(orphanRecheck)).toMatchObject({ rechecks: 1, uncounted: 1, malformed: 0 });
    expect(reviewRoute(prReviewHistory(orphanRecheck)).route).toBe('held');

    const platformOrig = withoutLoop(sha('a'), { run: 'r1', review_depth: depth('platform') });
    const platformCarry = placeReceipt(placeReceipt('## Summary\n', platformOrig), carried(platformOrig, sha('b'), 'base merge'));
    expect(prReviewHistory(platformCarry)).toMatchObject({ rounds: 0, uncounted: 0, malformed: 0 });
    expect(reviewRoute(prReviewHistory(platformCarry)).route).toBe('first');
  });

  test('placeRunEntry preserves voided audit rows when a later started stub lands for the same run', () => {
    let body = placeRunEntry('## Summary\n', runStub({ head: sha('a'), run: 'r1', status: 'voided', loop: loop({ passes: 1, rounds: 1 }) }));
    body = placeRunEntry(body, runStub({ head: sha('b'), run: 'r1', status: 'started', loop: loop({ passes: 1, rounds: 1 }) }));
    expect(receiptRuns(body).map(r => `${r.status}@${r.head[0]}`)).toEqual(['voided@a', 'started@b']);
    expect(prReviewHistory(body)).toMatchObject({ rounds: 1, full: 1, stubs: 1, uncounted: 0 });
  });

  test('stop with passes and invalid optional counter holds, incomplete carry does not throw, empty runs block is valid, and writers retain malformed lines', () => {
    // Stop carrying passes=2 with malformed optional scoped='0' holds instead of resetting to first.
    const badStop = placeRunEntry('## Summary\n', stopMarker({
      head: sha('a'), tree: sha('1'), run: 'r1', at: '2026-12-13T00:00:00Z',
      review_loop: { passes: 2, blocking_found: 0, deferred: 0, scoped: '0' as any },
    }));
    expect(prReviewHistory(badStop)).toMatchObject({ uncounted: 1, stubs: 1 });
    expect(reviewRoute(prReviewHistory(badStop)).route).toBe('held');

    // Receipt with incomplete carry (missing reason) does not throw and counts as malformed.
    const badCarry = '## Summary\n\n```gstack-ship-receipt\n' + JSON.stringify({ schema_version: 1, head: sha('b'), carry: { from: sha('a') } }) + '\n```\n';
    expect(prReviewHistory(badCarry)).toMatchObject({ uncounted: 1, malformed: 1 });
    expect(reviewRoute(prReviewHistory(badCarry)).route).toBe('held');

    // Empty closed runs block is not misclassified as unclosed.
    const emptyRuns = '## Summary\n\n```gstack-receipt-runs\n```\n';
    expect(prReviewHistory(emptyRuns)).toMatchObject({ uncounted: 0, malformed: 0, rounds: 0 });
    expect(reviewRoute(prReviewHistory(emptyRuns)).route).toBe('first');

    // placeRunEntry (e.g. abandonMarker) and placeReceipt retain malformed lines verbatim so a held PR cannot self-clear.
    const withMalformedRun = '## Summary\n\n```gstack-receipt-runs\n{broken-json\n' + JSON.stringify(runStub({ head: sha('a'), run: 'r1', status: 'started', loop: loop({ passes: 1, rounds: 1 }) })) + '\n```\n';
    const afterAbandon = placeRunEntry(withMalformedRun, abandonMarker({ head: sha('a'), run: 'r1', by: 'Lead', reason: 'parked' }));
    expect(afterAbandon).toContain('{broken-json');
    expect(prReviewHistory(afterAbandon)).toMatchObject({ malformed: 1, uncounted: 1 });
    expect(reviewRoute(prReviewHistory(afterAbandon)).route).toBe('held');

    const afterPlaceReceipt = placeReceipt(withMalformedRun, receipt(sha('a'), { passes: 1, rounds: 1 }, { run: 'r1' }));
    expect(afterPlaceReceipt).toContain('{broken-json');
    expect(prReviewHistory(afterPlaceReceipt)).toMatchObject({ malformed: 1, uncounted: 1 });
    expect(reviewRoute(prReviewHistory(afterPlaceReceipt)).route).toBe('held');

    // Replacing a malformed receipt block via placeReceipt preserves a malformed marker in runs so history stays held.
    const brokenReceiptBody = '## Summary\n\n```gstack-ship-receipt\n{broken\n```\n';
    const replacedBroken = placeReceipt(brokenReceiptBody, receipt(sha('c'), { passes: 1, rounds: 1 }, { run: 'r2' }));
    expect(prReviewHistory(replacedBroken)).toMatchObject({ rounds: 1, malformed: 1, uncounted: 1 });
    expect(reviewRoute(prReviewHistory(replacedBroken)).route).toBe('held');
  });

  test('unclosed runs/receipt blocks, malformed carries, empty runs before code blocks, compaction, cross-head stubs, and component-wise loop merge stay fail-closed and exact', () => {
    // 1. Unclosed runs block stays held after abandonMarker and placeReceipt (no hold clearing).
    const unclosedBody = '## Summary\n\n```gstack-ship-receipt\n' + JSON.stringify(receipt(sha('a'), { passes: 1, rounds: 1 }, { run: 'r1' })) + '\n```\n\n```gstack-receipt-runs\n' + JSON.stringify({ head: sha('0'), run: 'r0' }) + '\n';
    expect(reviewRoute(prReviewHistory(unclosedBody)).route).toBe('held');
    const abandonedUnclosed = placeRunEntry(unclosedBody, abandonMarker({ head: sha('a'), run: 'r1', by: 'Lead', reason: 'parked' }));
    expect(prReviewHistory(abandonedUnclosed)).toMatchObject({ malformed: 1, uncounted: 1 });
    expect(reviewRoute(prReviewHistory(abandonedUnclosed)).route).toBe('held');
    const placedUnclosed = placeReceipt(unclosedBody, receipt(sha('b'), { passes: 1, rounds: 1 }, { run: 'r2' }));
    expect(prReviewHistory(placedUnclosed)).toMatchObject({ malformed: 1, uncounted: 1 });
    expect(reviewRoute(prReviewHistory(placedUnclosed)).route).toBe('held');

    // 2. Receipt with valid review_loop but malformed carry (missing reason) stays malformed after placeReceipt.
    const badCarryValidLoop = '## Summary\n\n```gstack-ship-receipt\n' + JSON.stringify({ schema_version: 1, head: sha('b'), base: 'main', run: 'r1', review_loop: loop({ passes: 1, rounds: 1 }), carry: { from: sha('a') } }) + '\n```\n';
    expect(prReviewHistory(badCarryValidLoop)).toMatchObject({ malformed: 1, uncounted: 1 });
    const replacedBadCarry = placeReceipt(badCarryValidLoop, receipt(sha('c'), { passes: 1, rounds: 1 }, { run: 'r2' }));
    expect(prReviewHistory(replacedBadCarry)).toMatchObject({ malformed: 1, uncounted: 1 });
    expect(reviewRoute(prReviewHistory(replacedBadCarry)).route).toBe('held');

    // 3. Compaction preserves uncounted receipts, originals behind >30 carries, distinct runs behind >30 same-run retries, and bounds voided rows.
    let uncBody = placeReceipt('## Summary\n', withoutLoop(sha('0'), { run: 'r-unc' }));
    for (let i = 1; i <= 32; i++) uncBody = placeReceipt(uncBody, receipt(i.toString(16).padStart(40, '0'), { passes: 1, rounds: 1 }, { run: `r-${i}` }));
    expect(prReviewHistory(uncBody).uncounted).toBeGreaterThanOrEqual(1);
    expect(reviewRoute(prReviewHistory(uncBody)).route).toBe('held');

    const orig = receipt(sha('1'), { passes: 1, rounds: 1 }, { run: 'r-orig' });
    let carryBody = placeReceipt('## Summary\n', orig);
    for (let i = 2; i <= 34; i++) carryBody = placeReceipt(carryBody, carried(orig, i.toString(16).padStart(40, '0'), `carry ${i}`));
    expect(prReviewHistory(carryBody)).toMatchObject({ full: 1, rounds: 1, runs: 1, uncounted: 0 });
    expect(reviewRoute(prReviewHistory(carryBody)).route).toBe('final');

    let retryBody = placeReceipt('## Summary\n', receipt(sha('a'), { passes: 1, rounds: 1 }, { run: 'runA' }));
    retryBody = placeReceipt(retryBody, receipt(sha('b'), { passes: 1, rounds: 1 }, { run: 'runB' }));
    for (let i = 0; i < 32; i++) retryBody = placeReceipt(retryBody, receipt(sha('c'), { passes: 1, rounds: 1, blocking_found: i % 2 }, { run: 'runC' }));
    expect(prReviewHistory(retryBody)).toMatchObject({ full: 3, runs: 3, uncounted: 0 });
    expect(reviewRoute(prReviewHistory(retryBody)).route).toBe('read-only');

    let voidBody = '## Summary\n';
    for (let i = 0; i < 50; i++) voidBody = placeRunEntry(voidBody, runStub({ head: i.toString(16).padStart(40, '0'), run: `v-${i}`, status: 'voided', loop: loop({ passes: 1, rounds: 1 }) }));
    expect(receiptRuns(voidBody).filter(r => r.status === 'voided')).toHaveLength(30);

    // 4. Stronger started stub at head A coalesces with completing receipt at head B for the same run without double-counting.
    const stubA = placeRunEntry('## Summary\n', runStub({ head: sha('a'), run: 'r1', status: 'started', loop: loop({ passes: 1, fix_checks: 1, rounds: 1 }) }));
    const doneB = placeReceipt(stubA, receipt(sha('b'), { passes: 1, rounds: 1 }, { run: 'r1' }));
    expect(prReviewHistory(doneB)).toMatchObject({ runs: 1, stubs: 0, full: 1, rounds: 1, fix_checks: 1, uncounted: 0 });
    expect(reviewRoute(prReviewHistory(doneB)).route).toBe('final');

    // 5. Same-run, same-head rewrite from 2 full passes to (3 passes, 2 scoped = 1 full) never lowers full below 2.
    const twoFull = placeReceipt('## Summary\n', receipt(sha('a'), { passes: 2, rounds: 2 }, { run: 'r1' }));
    const threeWithScoped = placeReceipt(twoFull, receipt(sha('a'), { passes: 3, scoped: 2, rounds: 3 }, { run: 'r1' }));
    expect(prReviewHistory(threeWithScoped)).toMatchObject({ full: 2, scoped: 2, runs: 1, uncounted: 0 });
    expect(reviewRoute(prReviewHistory(threeWithScoped)).route).toBe('read-only');

    // 6. Empty closed runs block followed by a heading and another code fence never consumes the next fence.
    const emptyBeforeCode = '## Summary\n\n```gstack-receipt-runs\n```\n\n## Test plan\n\n```sh\nbun test\n```\n';
    expect(prReviewHistory(emptyBeforeCode)).toMatchObject({ rounds: 0, malformed: 0, uncounted: 0 });
    expect(reviewRoute(prReviewHistory(emptyBeforeCode)).route).toBe('first');
  });
});
