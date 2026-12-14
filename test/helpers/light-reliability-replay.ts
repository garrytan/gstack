/**
 * No-loss replay adapter for the zero-risk light reliability split.
 *
 * Only zero-risk code/light plans (class=code, depth=light, stepDepth=light, risk=[], errors=[],
 * no targeted classes) switch to brief_profile='light-reliability' and replace security/red-team
 * checklists with reliability. Every standard, full, gate, docs, tests, or risk-tagged plan stays
 * byte-identical to main.
 *
 * asMainBeforeLightSplit verifies that only strictly eligible zero-risk light code plans changed
 * and maps them back to main's pre-split dispatch shape so frozen historical grids keep their hashes.
 */
import { expect } from 'bun:test';
import type { Dispatch, PlanInput, ReviewPlan } from '../../lib/review-depth';

const LIGHT_SKIP = 'red-team (light depth, zero risk signals: the batched specialist carries the reliability checklist)';
const MAIN_SKIP = 'red-team (light depth: the batched specialist carries the Red Team prompt)';

export function asMainBeforeLightSplit(input: PlanInput, plan: ReviewPlan): { plan: ReviewPlan; split?: true } {
  const hasLight = plan.dispatches.some(d => d.brief_profile === 'light-reliability');
  if (!hasLight) return { plan };
  expect([plan.class, plan.depth, plan.stepDepth, plan.risk, plan.errors, input.targeted?.classes ?? []])
    .toEqual(['code', 'light', 'light', [], [], []]);
  const dispatches: Dispatch[] = plan.dispatches.map(d => {
    if (d.brief_profile !== 'light-reliability') return d;
    expect(['specialist', 'adversarial-native', 'outside-voice']).toContain(d.role);
    expect(d.name).not.toBe('security');
    expect(d.classes ?? []).toEqual([]);
    const { brief_profile: _bp, ...rest } = d;
    if (!rest.checklists) return rest;
    expect(rest.checklists).not.toContain('security');
    expect(rest.checklists).not.toContain('red-team');
    const restored: string[] = [];
    for (const c of rest.checklists) {
      if (c === 'reliability') restored.push('red-team');
      else {
        restored.push(c);
        if (c === 'testing') restored.push('security');
      }
    }
    return { ...rest, checklists: restored };
  });
  const skipped = plan.skipped.map(s => (s === LIGHT_SKIP ? MAIN_SKIP : s));
  return { plan: { ...plan, dispatches, skipped }, split: true };
}
