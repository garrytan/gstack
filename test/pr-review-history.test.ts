/**
 * GST-2673: /ship counts review rounds per pull request, across every head and /ship run, from the receipt and the
 * receipt-runs history the PR body already keeps (docs/review-policy.md#rounds-per-pull-request).
 */
import { describe, expect, test } from 'bun:test';
import { resolvePriorMarkNeeds, stopRunUpperBoundMs } from '../lib/branch-review-starts';
import { abandonMarker, historyLine, otherPrPriorRounds, placeRunEntry, priorMarker, prReviewHistory, retirePriorMarkInBody, reviewRoute, runStub, stopFrom, stopMarker, stopReviewLoop } from '../lib/pr-review-history';
import { mergeBodySections } from '../lib/gstack-post';
import { foldSections, unfoldSections } from '../lib/pr-body-shape';
import { splitAgentNotes, withAgentNotes } from '../lib/agent-notes';
import { isUnsettledRun } from '../lib/not-reviewed';
import { isReceiptBlocked } from '../lib/pr-receipt-footer';
import { extractReceipt, orderReceipt, placeReceipt, receiptRun, receiptRuns, renderReceiptBlock } from '../lib/ship-receipt';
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

  // Value: protects=an unanswered serious finding in the live notes when a post brings notes with no receipt, as gstack-post folds and merges them;
  //   fails_when=the history lands after the section's end, where receiptRuns never reads, or an older receipt's count goes with the receipt;
  //   seam=none (unfoldSections, mergeBodySections, foldSections); no_claim=the gh round trip
  test('notes with no receipt keep an unanswered finding inside the section, from the history or the receipt they replace', () => {
    const found = { passes: 1, rounds: 1, blocking_found: 1 };
    const notes = foldSections(withAgentNotes('## Summary\nnew prose\n', 'Extra notes'));
    const post = (live: string) => foldSections(mergeBodySections(unfoldSections(live), unfoldSections(notes)).body);
    const stub = placeRunEntry('## Summary\nprose\n', { head: sha('b'), run: 'r3', status: 'started', review_loop: loop(found) });
    const old = placeReceipt('## Summary\nprose\n', receipt(sha('a'), found, { run: 'r1' }));
    for (const [live, runs] of [[stub, ['r3']], [old, ['r1']], [placeReceipt(stub, receipt(sha('a'), found, { run: 'r1' })), ['r3', 'r1']]] as const) {
      const posted = post(foldSections(live));
      expect(receiptRuns(posted).map(r => r.run)).toEqual([...runs]);
      expect(receiptRuns(posted).every(isUnsettledRun)).toBe(true);
      expect(posted).toContain('Extra notes');
      expect(post(posted)).toBe(posted);
    }
    const top = placeReceipt(`${renderReceiptBlock(receipt(sha('a'), {}, { run: 'r1' }))}\n## Summary\nprose\n`, receipt(sha('c'), found, { run: 'r2' }));
    const started = placeRunEntry(top, { head: sha('b'), run: 'r3', status: 'started', review_loop: loop(found) });
    expect(splitAgentNotes(started).notes).toBeNull();
    const moved = post(started);
    expect(receiptRuns(moved).map(r => r.run)).toEqual(['r1', 'r3']);
    expect(extractReceipt(moved).receipt?.run).toBe('r2');
    expect(moved.match(/```gstack-ship-receipt/g)).toHaveLength(1);
    expect(post(moved)).toContain('"run":"r3"');
    const legacy = withAgentNotes(started, 'Fixes #14');
    expect(receiptRuns(legacy).map(r => r.run)).toEqual(['r1', 'r3']);
    expect(receiptRuns(post(legacy)).map(r => r.run)).toEqual(['r1', 'r3']);
    expect(receiptRuns(post(post(legacy))).map(r => r.run)).toEqual(['r1', 'r3', 'r2']);
    expect(post(legacy).match(/```gstack-receipt-runs/g)).toHaveLength(1);
    const first = receipt(sha('a'), {}, { run: 'r1' }), onTop = `${renderReceiptBlock(first)}\n## Summary\nprose\n`;
    const undone = receipt(sha('c'), {}, { run: 'r2', schema_version: 2, undo: 'revert' });
    for (const live of [onTop, `Opening.\n\n${onTop}`, placeReceipt('## Summary\nprose\n', first)]) {
      const again = placeRunEntry(live, { head: sha('b'), run: 'r1', status: 'voided', review_loop: loop(found) });
      expect(receiptRuns(again).some(isUnsettledRun)).toBe(true);
      for (const file of [notes, onTop, `${renderReceiptBlock({ ...first, pr: 42 })}\n## Summary\nprose\n`, `${renderReceiptBlock({ ...first, review_loop: Object.fromEntries(Object.entries(first.review_loop!).reverse()) as typeof first.review_loop })}\n## Summary\nprose\n`, foldSections(placeReceipt('## Summary\nprose\n', first)), `${renderReceiptBlock(undone)}\n## Summary\nprose\n`]) {
        const kept = foldSections(mergeBodySections(unfoldSections(foldSections(again)), unfoldSections(file)).body);
        expect(receiptRuns(kept).filter(isUnsettledRun), `${live}\n===\n${file}`).toHaveLength(1);
        expect(receiptRuns(foldSections(mergeBodySections(unfoldSections(kept), unfoldSections(onTop)).body)).filter(isUnsettledRun), kept).toHaveLength(1);
        const cut = '{"head":"bbbb","run":"r1","review_loop":{"blocking_fo', broken = again.replace(/^\{"head".*"r1".*\n(?=```)/m, () => `${cut}\n`);
        expect(broken).toContain(cut);
        const still = foldSections(mergeBodySections(unfoldSections(foldSections(broken)), unfoldSections(file)).body);
        expect(still.split(`\n${cut}\n`), `${broken}\n===\n${file}`).toHaveLength(2);
        expect(still).not.toContain('gstack-unread-lines');
      }
    }
    const quiet = placeRunEntry(old, { head: sha('d'), run: 'r4', status: 'started', review_loop: loop({ passes: 1, rounds: 1 }) });
    for (const added of [{ run: 'r5' }, { run: 'r5', schema_version: 2 as const, undo: 'revert' }]) {
      const onTop = withAgentNotes(`${renderReceiptBlock(receipt(sha('d'), {}, added))}\n## Summary\nnew prose\n`, 'Extra notes');
      const swapped = foldSections(mergeBodySections(unfoldSections(foldSections(quiet)), unfoldSections(foldSections(onTop))).body);
      expect(extractReceipt(swapped).receipt?.run).toBe('r5');
      expect(receiptRuns(swapped).map(r => r.run)).toEqual(['r4', 'r1']);
      expect(swapped.match(/```gstack-(?:ship-receipt|receipt-runs)/g)).toHaveLength(2);
    }
    const open = foldSections(started).replace(/(```gstack-receipt-runs\n[^`]*\n)```\n/, '$1');
    expect(open).not.toBe(foldSections(started));
    for (const file of [notes, `${renderReceiptBlock(undone)}\n## Summary\nprose\n`]) expect(() => mergeBodySections(unfoldSections(open), unfoldSections(file))).toThrow('has no closing fence');
    const damaged = withAgentNotes('## Summary\nnew prose\n', '```gstack-ship-receipt\nnot json\n```');
    expect(receiptRuns(mergeBodySections(old, damaged).body).map(r => r.run)).toEqual(['r1']);
  });

  // Value: protects=an unfinished run's serious count from a review list that says nothing about it; fails_when=a stub or stop counts as
  //   checked because it carries `reviews`, or a count that is not a positive number does; seam=none (isUnsettledRun); no_claim=who wrote the entry
  test('only a receipt that lists a review settles a serious count', () => {
    const run = { review_loop: loop({ passes: 1, rounds: 1, blocking_found: 1 }) };
    expect(isUnsettledRun({ ...run, reviews: 2 })).toBe(false);
    for (const status of ['started', 'voided']) expect(isUnsettledRun({ ...run, status, reviews: 2 })).toBe(true);
    expect(isUnsettledRun({ ...run, mark: 'stop', reviews: 2 })).toBe(true);
    for (const reviews of [undefined, null, 0, [], ['r']]) expect(isUnsettledRun({ ...run, reviews: reviews as unknown as number })).toBe(true);
    expect(isUnsettledRun({ status: 'started', review_loop: loop({ passes: 1, rounds: 1, blocking_found: 0 }) })).toBe(false);
    const wrote = (reviews: unknown) => receiptRun(receipt(sha('a'), { blocking_found: 1 }, { reviews: reviews as string[] }));
    expect(isUnsettledRun(wrote(['r-1']))).toBe(false);
    for (const reviews of ['a-review-id', [1], [''], {}, []]) expect(isUnsettledRun(wrote(reviews))).toBe(true);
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
  test('a stop marker carrying review_loop preserves rounds/full without a prior stub and routes to another review', () => {
    const body = placeRunEntry('## Summary\nprose\n', stopMarker({
      head: sha('b'),
      tree: sha('1'),
      run: 'r1',
      at: '2026-12-13T00:00:00Z',
      review_loop: loop({ passes: 3, blocking_found: 1, deferred: 0, fixed: 2, rounds: 3 }),
    }));
    const h = prReviewHistory(body);
    expect(h).toMatchObject({ rounds: 3, full: 3, scoped: 0, fix_checks: 0, runs: 0, stubs: 1, heads: 1, first_full: sha('b'), last_full: sha('b') });
    expect(reviewRoute(h).route).toBe('repeat');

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
    expect(reviewRoute(prReviewHistory(sameHead)).route).toBe('repeat');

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
    expect(reviewRoute(prReviewHistory(withNewRun)).route).toBe('repeat');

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
    expect(reviewRoute(prReviewHistory(reusedReceipt)).route).toBe('repeat');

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
    expect(reviewRoute(prReviewHistory(priorReceiptThenStub)).route).toBe('repeat');

    // Stop -> void -> replacement stop at the same run and head counts the replacement once, not twice.
    const voidThenRestop = placeRunEntry(
      placeRunEntry(
        placeRunEntry('## Summary\nprose\n', stopMarker({ head: sha('a'), tree: sha('1'), run: 'r1', at: '2026-12-13T00:00:00Z', review_loop: loop({ passes: 1, rounds: 1 }) })),
        runStub({ head: sha('a'), run: 'r1', status: 'voided', loop: loop({ passes: 1, rounds: 1 }) }),
      ),
      stopMarker({ head: sha('a'), tree: sha('1'), run: 'r1', at: '2026-12-13T00:01:00Z', review_loop: loop({ passes: 1, rounds: 1 }) }),
    );
    expect(prReviewHistory(voidThenRestop)).toMatchObject({ rounds: 1, full: 1, runs: 0, stubs: 1, heads: 1 });
    expect(reviewRoute(prReviewHistory(voidThenRestop)).route).toBe('repeat');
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

  test('official outside-only passes with passes=0 and rounds=2 preserve cumulative 2 across receipts and stops without breaking legacy fix_checks or 0-round stops', () => {
    const single = placeReceipt('', receipt(sha('a'), { passes: 0, blocking_found: 0, deferred: 0, rounds: 2 }, { run: 'outside-2' }));
    expect(prReviewHistory(single)).toMatchObject({ rounds: 2, full: 2, scoped: 0, runs: 1, stubs: 0 });
    expect(reviewRoute(prReviewHistory(single)).route).toBe('repeat');

    let twoRuns = placeReceipt('', receipt(sha('a'), { passes: 0, blocking_found: 0, deferred: 0, rounds: 1 }, { run: 'outside-r1' }));
    twoRuns = placeReceipt(twoRuns, receipt(sha('b'), { passes: 0, blocking_found: 0, deferred: 0, rounds: 1 }, { run: 'outside-r2' }));
    expect(prReviewHistory(twoRuns)).toMatchObject({ rounds: 2, full: 2, runs: 2, stubs: 0 });

    const stoppedOutside = placeRunEntry('## Summary\n', stopMarker({
      head: sha('b'), tree: sha('c'), run: 'outside-stop',
      review_loop: { passes: 0, blocking_found: 1, deferred: 0, rounds: 2 },
    }));
    expect(prReviewHistory(stoppedOutside)).toMatchObject({ rounds: 2, full: 2, stubs: 1, runs: 0 });

    const legacyFixCheck = placeReceipt('', receipt(sha('a'), { passes: 1, blocking_found: 0, deferred: 0, fix_checks: 1, rounds: 2 }, { run: 'legacy-fc' }));
    expect(prReviewHistory(legacyFixCheck)).toMatchObject({ rounds: 1, full: 1, fix_checks: 1, runs: 1 });

    const zeroPreReview = placeRunEntry('## Summary\n', stopMarker({
      head: sha('a'), tree: sha('b'), run: 'pre-review-0',
      review_loop: { passes: 0, blocking_found: 1, deferred: 0, rounds: 0 },
    }));
    expect(prReviewHistory(zeroPreReview)).toMatchObject({ rounds: 0, full: 0, stubs: 0, runs: 0 });
  });

  test('priorMarker preserves unreceipted prior rounds as a singleton without blocking receipts or colliding with same-head runs', () => {
    const r2 = receipt(sha('b'), { passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }, { run: 'run-2' });
    let body = placeRunEntry('## Summary\n', priorMarker({ head: sha('b'), rounds: 1, full: 1 }));
    body = placeReceipt(body, r2);
    expect(prReviewHistory(body)).toMatchObject({ rounds: 2, full: 2, scoped: 0, runs: 2, stubs: 0 });
    expect(reviewRoute(prReviewHistory(body)).route).toBe('repeat');
    expect(isReceiptBlocked(r2, receiptRuns(body))).toBeNull();

    // Repeated placement replaces the singleton instead of duplicating it.
    body = placeRunEntry(body, priorMarker({ head: sha('b'), rounds: 1, full: 1 }));
    expect(receiptRuns(body).filter(r => r.mark === 'prior')).toHaveLength(1);
    expect(prReviewHistory(body)).toMatchObject({ rounds: 2, full: 2, runs: 2, stubs: 0 });

    // otherPrPriorRounds separates mark:prior from receipt/stop priors and excludes the active run.
    const forRun2 = otherPrPriorRounds(body, 'run-2');
    expect(forRun2).toMatchObject({ rounds: 1, full: 1, priorMarkRounds: 1, priorMarkFull: 1 });
    const forRun3 = otherPrPriorRounds(body, 'run-3');
    expect(forRun3).toMatchObject({ rounds: 2, full: 2, priorMarkRounds: 1, priorMarkFull: 1 });
    expect(forRun3.byHead.get(sha('b'))).toBe(1);

    // Zero-round prior marker contributes nothing.
    const emptyPrior = placeRunEntry('## Summary\n', priorMarker({ head: sha('a'), rounds: 0, full: 0 }));
    expect(prReviewHistory(emptyPrior)).toMatchObject({ rounds: 0, full: 0, runs: 0, stubs: 0 });
  });

  test('covered_runs retires priorMarker when the covered run lands (read-time and write-time) without conflating independent same-head runs', () => {
    const h1 = sha('a');
    const rA = receipt(h1, { passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }, { run: 'run-A' });
    const rB = receipt(h1, { passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }, { run: 'run-B' });

    // B lands first with priorMarker covering run-A on the same head h1: total is 2.
    let body = placeRunEntry('## Summary\n', priorMarker({ head: h1, rounds: 1, full: 1, coveredRuns: ['run-A'] }));
    body = placeReceipt(body, rB);
    expect(prReviewHistory(body)).toMatchObject({ rounds: 2, full: 2, runs: 2, stubs: 0 });

    // Even direct placeReceipt(body, rA) retires run-A at read time -> total stays 2 (not 3).
    const directDelayed = placeReceipt(body, rA);
    expect(prReviewHistory(directDelayed)).toMatchObject({ rounds: 2, full: 2, runs: 2, stubs: 0 });

    // Write-time retirePriorMarkInBody removes the fully retired mark cleanly.
    const retired = placeReceipt(retirePriorMarkInBody(body, { run: 'run-A', head: h1, rounds: 1, full: 1 }), rA);
    expect(receiptRuns(retired).some(r => r.mark === 'prior')).toBe(false);
    expect(prReviewHistory(retired)).toMatchObject({ rounds: 2, full: 2, runs: 2, stubs: 0 });

    // Partial retirement: mark(2, covered_runs:['run-A']) reduces to mark(1) when run-A lands, keeping the unknown prior.
    const mixed = placeRunEntry('## Summary\n', priorMarker({ head: h1, rounds: 2, full: 2, coveredRuns: ['run-A'] }));
    const partial = placeReceipt(retirePriorMarkInBody(mixed, { run: 'run-A', head: h1, rounds: 1, full: 1 }), rA);
    expect(receiptRuns(partial).filter(r => r.mark === 'prior')).toEqual([
      expect.objectContaining({ mark: 'prior', review_loop: expect.objectContaining({ rounds: 1 }) }),
    ]);
    expect(prReviewHistory(partial)).toMatchObject({ rounds: 2, full: 2, runs: 2, stubs: 0 });

    // Partial retirement with duplicate covered_runs for the landing run strips residual self-reference so the landing receipt never self-retires its remaining excess round.
    const dupCov = placeRunEntry('## Summary\n', priorMarker({ head: h1, rounds: 2, full: 2, coveredRuns: ['run-A', 'run-A'] }));
    const dupPartial = placeReceipt(retirePriorMarkInBody(dupCov, { run: 'run-A', head: h1, rounds: 1, full: 1 }), rA);
    const dupMark = receiptRuns(dupPartial).find(r => r.mark === 'prior');
    expect(dupMark?.covered_runs).toBeUndefined();
    expect(prReviewHistory(dupPartial)).toMatchObject({ rounds: 2, full: 2, runs: 2, stubs: 0 });

    // resolvePriorMarkNeeds never lists the writer's own run in covered_runs (prevents self-retirement of own excess records), while still covering other unreceipted runs.
    const emptyPriors = otherPrPriorRounds('## Summary\n', 'run-B');
    const ownOnly = resolvePriorMarkNeeds({
      run: 'run-B', extR: 0, extF: 0,
      priorLocal: [{ source: 'dispatch', round_kind: 'full', run: 'run-B', head: h1, tree: sha('t'), started_at: '2026-12-13T00:00:00Z' }],
      otherPriors: emptyPriors,
    });
    expect(ownOnly).toEqual({ neededRounds: 1, neededFull: 1, shouldWrite: true, coveredRuns: [] });
    const mixedOwnAndOther = resolvePriorMarkNeeds({
      run: 'run-B', extR: 0, extF: 0,
      priorLocal: [
        { source: 'dispatch', round_kind: 'full', run: 'run-B', head: h1, tree: sha('t'), started_at: '2026-12-13T00:00:00Z' },
        { source: 'dispatch', round_kind: 'full', run: 'run-A', head: h1, tree: sha('t'), started_at: '2026-12-13T00:00:01Z' },
      ],
      otherPriors: emptyPriors,
    });
    expect(mixedOwnAndOther).toEqual({ neededRounds: 2, neededFull: 2, shouldWrite: true, coveredRuns: ['run-A'] });

    // stopRunUpperBoundMs returns null when the stopping run has no ledger anchor (never mistakes an earlier run for a later run), and returns the next run's timestamp when anchored.
    const t1 = '2026-12-14T00:00:01.000Z', t2 = '2026-12-14T00:00:05.000Z';
    const recs = [
      { source: 'dispatch' as const, round_kind: 'full' as const, run: 'run-A', head: h1, tree: sha('t'), started_at: t1 },
      { source: 'dispatch' as const, round_kind: 'full' as const, run: 'run-B', head: h1, tree: sha('t'), started_at: t2 },
    ];
    expect(stopRunUpperBoundMs(recs, { run: 'run-unanchored', since: '2026-12-14T00:00:00.000Z' })).toBeNull();
    expect(stopRunUpperBoundMs(recs, { run: 'run-A', since: '2026-12-14T00:00:00.000Z' })).toBe(Date.parse(t2));
    expect(stopRunUpperBoundMs(recs, { run: 'run-B', since: '2026-12-14T00:00:00.000Z' })).toBeNull();

    // Two genuinely independent same-head runs where A has no run association: B at h1 must NOT retire the unattributed prior.
    const indep = placeReceipt(placeRunEntry('## Summary\n', priorMarker({ head: h1, rounds: 1, full: 1 })), rB);
    expect(prReviewHistory(indep)).toMatchObject({ rounds: 2, full: 2, runs: 2, stubs: 0 });
  });
});

describe('route (F1: the merge head gets a full review; a re-check is advice only)', () => {
  test('no prior full round: the first full round, as today', () => {
    expect(reviewRoute({ full: 0 })).toMatchObject({ route: 'first' });
  });

  test('after any number of full rounds a new head gets a fresh full review', () => {
    for (const full of [1, 2, 30]) expect(reviewRoute({ full })).toMatchObject({ route: 'repeat', reason: expect.stringContaining('a fresh full review') });
  });

  test('a re-check carry from an old receipt adds no full round, so it never moves the route', () => {
    const r1 = receipt(sha('a'), { passes: 1, rounds: 1 }, { run: 'r1' });
    const body = placeReceipt(placeReceipt('', r1), carried(r1, sha('b'), 'scoped re-check by x (range-diff 3 lines)'));
    expect(reviewRoute(prReviewHistory(body)).route).toBe('repeat');
  });

  test('the history line carries no drift or re-check-blocker fields', () => {
    const line = historyLine('7', prReviewHistory(placeReceipt('', receipt(sha('a'), { passes: 1, rounds: 1 }))));
    expect(line).toStartWith('PR_REVIEW_HISTORY: pr=#7 rounds=1 full=1 ');
    expect(line).not.toMatch(/drift|recheck_blocked/);
  });
});
