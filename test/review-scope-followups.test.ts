/**
 * PR 2 of the /ship + /review convergence lane: the review-scope follow-ups
 * from PR 1's review notes. A Step 11 late defer is a review-log row that
 * counts under deferred and is not a pass.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { LATE_DEFER_SKILL, reviewLoopLine, summarizeReviewLoop } from '../lib/review-scope';
import { reviewFreshness } from '../lib/review-evidence';

describe('late defers from Step 11', () => {
  test('a review-late-defer row adds its deferred findings, is not counted as a pass, and is invisible to review freshness', () => {
    const late = { skill: LATE_DEFER_SKILL, via: 'ship', timestamp: '2026-10-26T10:30:00Z', pass: 2, review_scope: 'frozen', findings: [
      { fingerprint: 'c:9:z', blocking: true, locus: 'outside', scope: 'defer', action: 'deferred', issue: null }, { fingerprint: 'b:1:y', blocking: true, locus: 'outside', scope: 'defer', action: 'deferred', issue: 5 }] };
    const rows = [
      { skill: 'review', via: 'ship', timestamp: '2026-10-26T10:00:00Z', pass: 1, review_scope: 'frozen', findings: [
        { fingerprint: 'a:1:x', blocking: true, action: 'auto-fixed' }, { fingerprint: 'b:1:y', blocking: true, locus: 'outside', scope: 'defer', action: 'deferred', issue: 5 }] },
      { skill: 'review', via: 'ship', timestamp: '2026-10-26T10:20:00Z', pass: 2, review_scope: 'frozen', findings: [] },
      late,
      { skill: 'adversarial-review', via: 'ship', timestamp: '2026-10-26T10:25:00Z', findings: [{ fingerprint: 'd:1:w', blocking: true, locus: 'outside', scope: 'defer', action: 'deferred' }] },
    ];
    const s = summarizeReviewLoop(rows, '2026-10-26T09:30:00Z', [], [], [], { outsideDiff: () => true });
    expect(s).toEqual({ passes: 2, blocking_found: 4, deferred: 3, noted: 0, fixed: 1, scope: 'frozen', rounds: 2 });
    expect(summarizeReviewLoop(rows, '2026-10-26T09:30:00Z').open).toEqual(['b:1:y', 'c:9:z', 'd:1:w']);
    expect(reviewLoopLine(s)).toBe('REVIEW_LOOP: passes=2 blocking_found=4 deferred=3 noted=0 fixed=1 scope=frozen');
    expect(LATE_DEFER_SKILL).toBe('review-late-defer');
    // A `review` row logged without a start token would be the newest review row and read UNVERIFIED; the late-defer row is not a diff review at all.
    expect(reviewFreshness(late, 'abc')).toBeUndefined();
    expect(reviewFreshness({ ...late, skill: 'review' }, 'abc')?.status).toBe('UNVERIFIED');
  });
});
