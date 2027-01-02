import type { PlanSkillObservation } from './claude-pty-runner';

/**
 * The AskUserQuestion format forbids writing a decision to the plan file as a
 * substitute for asking, so a plan file with a `## Decisions` section fails.
 */
export function assertNoPlanFileDecisions(observation: PlanSkillObservation, hasDecisions: (planFile: string) => boolean): void {
  if (observation.outcome === 'plan_ready' && observation.planFile && hasDecisions(observation.planFile)) {
    throw new Error(`plan file ${observation.planFile} carries a ## Decisions section: decisions must be asked ` +
      `(AskUserQuestion or the prose fallback), not written to the plan as a substitute.\n` +
      `--- evidence (last 2KB) ---\n${observation.evidence}`);
  }
}
