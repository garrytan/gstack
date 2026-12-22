/**
 * GST-2673: --prior-full and --prior-rounds (from PR_REVIEW_FLAGS) carry the rounds earlier /ship runs on the PR ran. They are
 * printed as pr_rounds= and never change the plan: there is no review round limit.
 */
import { describe, expect, test } from 'bun:test';
import { nextStep, type History } from '../lib/review-depth';

const h = (x: Partial<History>): History => ({ fullPasses: 0, last: 'none', ...x });
const COUNTS = [{ priorRounds: 2, priorFull: 1 }, { priorRounds: 4, priorFull: 2 }, { priorRounds: 6, priorFull: 3 }, { priorRounds: 100, priorFull: 100 }] as const;

describe('prior PR rounds never change the plan', () => {
  // Value: protects=a PR gets the same next step whatever number of rounds it already had, in both tables; fails_when=a prior
  //   round count turns a pass into a read-only one, a stop or a Captain decision; seam=nextStep; no_claim=the CLI's pr_rounds=
  //   print (pr-round-cli)
  test('every fix, open blocker and clean pass plans what it plans on a PR with no prior rounds', () => {
    for (const lean of [false, true]) for (const fullPasses of [1, 2]) for (const prior of COUNTS)
      for (const x of [{}, { fixedBelow: true }, { fixedBlocking: true }, { touchedGate: true }, { touchedGate: true, fixedBelow: true }, { blockingOpen: true }])
        for (const depth of ['light', 'standard', 'full'] as const) {
          const at = h({ fullPasses, last: 'full', lean, ...x });
          expect([lean, prior, x, depth, nextStep({ ...at, ...prior }, depth)]).toEqual([lean, prior, x, depth, nextStep(at, depth)]);
        }
  });

  test('pass 1 on a new head is the ordinary full pass, never read-only', () => {
    for (const lean of [false, true]) for (const prior of COUNTS) {
      const n = nextStep(h({ ...prior, lean }));
      expect(n).toEqual(nextStep(h({ lean })));
      expect([n.step, n.readOnly]).toEqual(['full', undefined]);
    }
  });

  test('a fix gets a full pass on the range and names no cap or Captain decision', () => {
    for (const lean of [false, true]) for (const prior of COUNTS) for (const fix of [{ fixedBelow: true }, { fixedBlocking: true }, { touchedGate: true }]) {
      const n = nextStep(h({ ...prior, fullPasses: 2, last: 'full', lean, ...fix }), 'standard');
      expect(n.step).toBe('full');
      expect(n.reason).toContain('full pass on the range');
      expect(n.reason).not.toMatch(/PR_ROUND_CAP|read-only|Captain|\d of 2/);
    }
  });

  test('gate class still runs Step 11\'s voices before the open-blocker stop', () => {
    expect(nextStep(h({ priorFull: 2, fullPasses: 1, last: 'full', blockingOpen: true, gate: true, adversarialRan: false }), 'standard').step).toBe('voices');
  });

  test('a blocking finding still open stops, with or without prior rounds', () => {
    for (const priorFull of [0, 1, 2, 100]) expect(nextStep(h({ priorFull, fullPasses: 1, last: 'full', blockingOpen: true }), 'standard').step).toBe('stop');
  });
});
