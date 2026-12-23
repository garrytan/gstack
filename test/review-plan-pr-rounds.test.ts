/**
 * Rounds earlier /ship runs on the pull request already ran (--prior-rounds, --prior-full from PR_REVIEW_FLAGS) are printed as
 * pr_rounds= and never change the next step.
 */
import { describe, expect, test } from 'bun:test';
import { nextStep, type History } from '../lib/review-depth';

const h = (x: Partial<History>): History => ({ fullPasses: 0, last: 'none', ...x });

describe('earlier rounds on the pull request', () => {
  test('any number of earlier rounds leaves every step as it is, in both tables', () => {
    const after = { fullPasses: 1, last: 'full' } as const;
    for (const lean of [false, true]) for (const [x, step] of [[{}, 'full'], [after, 'done'], [{ ...after, fixedBelow: true }, 'full'], [{ ...after, fixedBlocking: true }, 'full'], [{ ...after, touchedGate: true }, 'full'], [{ ...after, blockingOpen: true }, 'stop']] as const) {
      const first = nextStep(h({ lean, ...x }), 'standard');
      expect([lean, x, first.step, first.readOnly]).toEqual([lean, x, step, undefined]);
      for (const prior of [1, 2, 3, 12]) expect(nextStep(h({ lean, ...x, priorRounds: prior * 2, priorFull: prior }), 'standard')).toEqual(first);
    }
  });

  test('gate class still runs Step 11\'s voices before a stop on an open blocker', () => {
    expect(nextStep(h({ priorFull: 2, fullPasses: 1, last: 'full', blockingOpen: true, gate: true, adversarialRan: false }), 'standard').step).toBe('voices');
  });
});
