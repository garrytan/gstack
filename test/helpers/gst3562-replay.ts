/**
 * GST-3562 A's no-loss replay. /ship plans no new fix-check: a fix that main at 0408128 (v1.102.2.0) answered with a fix-check
 * now gets a full pass on the range. The 2-round cap main had is gone, so a fix at any round gets the same full pass. The Captain ruled on 2026-11-23 under rule 15 (approval
 * a-6ec01c09edf8): "Only B removes a reader that can block a merge. A replaces narrow re-checks with full rounds…".
 *
 * asMainBeforeGst3562 plans the input with main's frozen transition table (mainNextStep) through planReviewAt. When that plan
 * equals the branch's, it returns the branch's plan. Otherwise it asserts the change is one of the kinds the ruling allows and
 * returns main's plan, so a grid hash frozen to an older main still matches after the earlier adapters run:
 *   a. main planned a fix-check; the branch plans a full or scoped pass on the same range that keeps main's readers: a
 *      full-effort reader excluding nothing main's fix-check read, and each of main's other readers (the targeted brief may
 *      ride on the one adversarial reader, as R65's merged reader carries it).
 *   b. both plans take the same stop, voices or done step and differ only in its reason text.
 *   d. main was done with an unread below-floor fix; the branch reviews it (a full pass, or the voices before one).
 *   e. the round count alone decided main's step (its reason names the 2-round cap or the rounds spent) and the branch, which has
 *      no round limit, plans the ordinary full pass. Every reader main dispatched there is kept, except the native adversarial
 *      after Step 11 already ran it, which any full pass skips (once per invocation).
 *   g. main planned a scoped pass after a small blocking fix; the branch plans a full pass on the same range that keeps main's
 *      readers the way kind a does, so no reader runs outside the pass record (GST-3562 part 3; Captain GStack Minder, 2026-11-24),
 *      and each specialist main dispatched is read by a branch specialist under its name or checklist excluding no more paths.
 *   h. a history main accepted and the branch no longer can be given (GST-3562 part 4): a fix-check as the last step, a fix-check
 *      count, or a fix-check or round grant. Since part 1 no plan names a fix-check, and part 4 removed the flags that carried them
 *      (gstack-review-plan refuses --last fix-check, --fix-checks, --grant, --round-grant and --stop), so no run reaches this state;
 *      main's plan is read back unchanged.
 */
import { expect } from 'bun:test';
import { planReviewAt, type PlanInput, type ReviewPlan } from '../../lib/review-depth';
import { mainNextStep } from '../fixtures/review-depth-main/next-step-0408128';

export type Gst3562Kind = 'a' | 'b' | 'd' | 'e' | 'g' | 'h';

/** Main's reasons that name the round count as what decided the step. */
const COUNT_DECIDED = /round cap|read-only final review|PR_ROUND_CAP|, the cap\b|after 2 rounds|its full round \d of 2/;

/** Kind h: a history field gstack-review-plan no longer accepts (GST-3562 part 4). */
export function retiredHistory(h: PlanInput['history']): boolean {
  return h.last === 'fix-check' || h.granted !== undefined || h.roundGrant !== undefined || h.grantedStop !== undefined || h.chained === true || (h.fixChecks ?? 0) > 0;
}

export function asMainBeforeGst3562(input: PlanInput, plan: ReviewPlan): { plan: ReviewPlan; kind?: Gst3562Kind } {
  const main = planReviewAt(input, mainNextStep);
  if (Bun.deepEquals(main, plan)) return { plan };
  const h = input.history;
  const [was, now] = [main.next, plan.next];
  const kind: Gst3562Kind | undefined =
    retiredHistory(h) ? 'h'
    : was.step === now.step && ['stop', 'voices', 'done'].includes(now.step) ? 'b'
    : was.step === 'fix-check' && (now.step === 'full' || now.step === 'scoped') && now.reason.includes('GST-3562 A') ? 'a'
    : was.step === 'done' && !!h.fixedBelow && ['full', 'stop', 'voices', 'fix-check'].includes(now.step) ? 'd'
    : COUNT_DECIDED.test(was.reason) && (now.step === 'full' || now.step === 'platform') && !now.readOnly ? 'e'
    : was.step === 'scoped' && now.step === 'full' && now.reason.includes('never a scoped pass') ? 'g'
    : undefined;
  expect([h, was, now, kind]).toEqual([h, was, now, expect.any(String)]);
  if (kind === 'b') expect({ ...plan, next: was }).toEqual(main);
  if (kind === 'e') {
    const lost = main.dispatches.filter(d => d.role !== 'fix-check' && !plan.dispatches.some(p => p.role === d.role || (d.role === 'targeted' && p.role === 'adversarial-native' && !!p.classes?.length)) && !(d.role === 'adversarial-native' && input.adversarialRan));
    expect([h, plan.mode, lost]).toEqual([h, plan.mode, []]);
  }
  if (kind === 'a' || kind === 'g') {
    const lost = main.dispatches.filter(d => d.role === 'fix-check'
      ? !plan.dispatches.some(p => p.role !== 'targeted' && p.effort === 'full' && p.exclude.every(e => d.exclude.includes(e)))
      : !plan.dispatches.some(p => p.role === d.role || (d.role === 'targeted' && p.role === 'adversarial-native' && !!p.classes?.length)));
    expect([h, plan.mode, lost]).toEqual([h, plan.mode, []]);
  }
  if (kind === 'g') {
    const unread = main.dispatches.filter(d => d.role === 'specialist' && !plan.dispatches.some(p => p.role === 'specialist'
      && (p.name === d.name || !!p.checklists?.includes(d.name as never)) && p.exclude.every(e => d.exclude.includes(e))));
    expect([h, unread]).toEqual([h, []]);
  }
  return { plan: main, kind };
}
