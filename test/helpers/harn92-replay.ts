/**
 * HARN-92's no-loss replay. On gate class before Step 11 ran (no --adversarial-ran), a loop that main left done now plans
 * Step 11's voices first (NextStep.thenDone), so gstack-review-plan, gstack-review-dispatch pass --voices and the receipt agree
 * that the head still owes them (harness-evals#681: NEXT: done, PASS: none, then RECEIPT_INVALID). The change only adds readers:
 * asMainBeforeHarn92 replans the case with the done the table held before, checks that main dispatched nothing there, that it is
 * a gate-class case before Step 11, that every reader the branch adds is a Step 11 voice (the native adversarial or R65's one
 * reader, the outside voice, the targeted reader) and that main's skip lines are kept, and reads the plan back as main's, so
 * every grid frozen to an older main keeps its hash.
 */
import { expect } from 'bun:test';
import { nextStep, planReviewAt, type PlanInput, type ReviewPlan } from '../../lib/review-depth';

const VOICE_ROLES = ['adversarial-native', 'outside-voice', 'targeted'];
const TAIL = '--adversarial-ran (';

export function asMainBeforeHarn92(input: PlanInput, plan: ReviewPlan): { plan: ReviewPlan; added?: true } {
  if (!plan.next.thenDone) return { plan };
  const main = planReviewAt(input, (h, d) => {
    const n = nextStep(h, d);
    return n.thenDone ? { step: 'done', reason: n.reason.slice(n.reason.indexOf(TAIL) + TAIL.length, -1) } : n;
  });
  const h = input.history;
  expect([h, plan.class, !!input.adversarialRan, main.next.step, main.dispatches, plan.dispatches.filter(d => !VOICE_ROLES.includes(d.role)), main.skipped.filter(s => !plan.skipped.includes(s))])
    .toEqual([h, 'gate', false, 'done', [], [], []]);
  expect(plan.dispatches.length).toBeGreaterThan(0);
  return { plan: main, added: true };
}
