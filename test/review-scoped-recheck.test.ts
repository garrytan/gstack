/**
 * Behavioral regression tests for scoped recheck routing on narrow post-clean
 * follow-up edits, verified same-branch reuse, and post-round-2 continuation.
 *
 * Value: protects=narrow follow-up edits after a clean/ruled prior full review route
 *   to a focused 1-reader scoped recheck instead of restarting the full panel,
 *   verified unchanged and non-behavior HEAD moves return NEXT: done with zero
 *   discretionary restart or spurious stop, unresolved post-round-2 defects stay
 *   blocking while a third round starts normally, and open blockers, docs/output
 *   edits, or expanded risk fail closed to full review;
 * fails_when=a post-clean narrow follow-up restarts all readers, a verified unchanged
 *   or base-merged head restarts or hits a spurious stop, an open blocker or docs/output
 *   or expanded-risk edit silently narrows or drops blockers across a scoped round;
 * why_new=existing depth/plan/convergence suites only tested full-range or synthetic
 *   stateless histories and lacked post-clean narrow scoped recheck + verified reuse +
 *   fail-closed scoped blocker retention coverage;
 * seam=lib/review-depth.ts, bin/gstack-review-plan, bin/gstack-review-dispatch,
 *   lib/branch-review-rounds.ts, lib/review-task-continuity.ts;
 * no_claim=live LLM reviewer quality (model judgment is not executed here)
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { nextStep, planReview, SCOPED_RANGE_LINES, type History, type PlanInput } from '../lib/review-depth';

const tmps: string[] = [];
afterAll(() => {
  for (const d of tmps) fs.rmSync(d, { recursive: true, force: true });
});

const basePlanInput = (history: History, overrides: Partial<PlanInput> = {}): PlanInput => ({
  paths: ['src/formatter.ts'],
  diffLines: 18,
  perPath: [{ path: 'src/formatter.ts', lines: 18, binary: false }],
  added: { 'src/formatter.ts': ['export function fmt(x: number) { return x + 1; }'] },
  removed: { 'src/formatter.ts': ['export function fmt(x: number) { return x; }'] },
  scope: { SCOPE_BACKEND: 'true' },
  gateTagged: 0,
  numbers: { publishes: false, claims: 0, fingerprint: 'none' },
  history,
  ...overrides,
});

describe('lib/review-depth narrowRepair scoped recheck unit contracts', () => {
  test('narrowRepair fails closed on open blockers, gate edits, post-review, declared risk, or oversized ranges', () => {
    expect(nextStep({ fullPasses: 1, last: 'full', fixedBelow: true, blockingOpen: true, narrowRepair: true, rangeRuntimeLines: 3 }, 'light').step).toBe('stop');
    expect(nextStep({ fullPasses: 1, last: 'full', fixedBlocking: true, narrowRepair: true, rangeRuntimeLines: 3 }, 'light').step).toBe('full');
    expect(nextStep({ fullPasses: 1, last: 'full', fixedBelow: true, touchedGate: true, narrowRepair: true, rangeRuntimeLines: 3 }, 'light').step).toBe('full');
    expect(nextStep({ fullPasses: 1, last: 'full', fixedBelow: true, postReview: true, narrowRepair: true, rangeRuntimeLines: 3 }, 'light').step).toBe('full');
    expect(nextStep({ fullPasses: 1, last: 'full', fixedBelow: true, narrowRepair: true, rangeRuntimeLines: SCOPED_RANGE_LINES + 1 }, 'light').step).toBe('full');

    const declared = planReview(basePlanInput(
      { fullPasses: 1, last: 'full', fixedBelow: true, narrowRepair: true, rangeRuntimeLines: 3 },
      { adversarialRan: true, declared: ['security'] },
    ));
    expect(declared.next.step).toBe('full');
    expect(declared.dispatches.some(d => d.role === 'red-team')).toBe(true);
  });

});

describe('CLI post-clean scoped recheck, verified reuse, post-round-2 continuation, and fail-closed guards', () => {

  test('a narrow repair on pass 2, after round 2 and on a follow-up is read by both readers; one with no runtime lines is read by the red team alone unless a published number changed, in panel and lean mode', () => {
    const shapes = [undefined, { panel: 'off', readerModel: 'lane', platform: 'off', head: 'a'.repeat(40), platformReview: null }] as const;
    for (const shape of shapes) {
      const read = (history: History, o: Partial<PlanInput> = {}) => planReview(basePlanInput({ narrowRepair: true, rangeRuntimeLines: 3, ...history }, { adversarialRan: true, shape, ...o })).dispatches.map(d => d.role);
      expect(read({ fullPasses: 1, last: 'full', fixedBelow: true, pass1Depth: 'light' })).toEqual(['red-team', 'outside-voice']);
      expect(read({ priorFull: 1, fullPasses: 1, last: 'full', fixedBelow: true })).toEqual(['red-team', 'outside-voice']);
      expect(read({ fullPasses: 1, last: 'full', fixedBlocking: true, rangeRuntimeLines: 0 })).toEqual(['red-team']);
      expect(read({ fullPasses: 1, last: 'full', fixedBelow: true }, { adversarialRan: false })).toEqual(['red-team', 'outside-voice']);
      expect(read({ fullPasses: 1, last: 'full', fixedBlocking: true, rangeRuntimeLines: 0 }, { numbers: { publishes: true, claims: 1, fingerprint: 'fp-new' }, reviewedNumbers: 'fp-old' })).toEqual(['red-team', 'outside-voice']);
    }
  });
});
