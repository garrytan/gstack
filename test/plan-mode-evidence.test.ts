import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { assertNoPlanFileDecisions } from './helpers/plan-mode-evidence';
import { planFileHasDecisionsSection, type PlanSkillObservation } from './helpers/claude-pty-runner';

// Plan-file decision substitutes (stored observations).
{
  const base = { outcome: 'asked', summary: '', evidence: '', elapsedMs: 1 } as unknown as PlanSkillObservation;
  const targetingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-mode-targeting-'));
  afterAll(() => fs.rmSync(targetingDir, { recursive: true, force: true }));
  const plan = (name: string, body: string) => { const file = path.join(targetingDir, name); fs.writeFileSync(file, body); return file; };

  describe('plan-file decision substitute', () => {
    test('a plan_ready plan file with ## Decisions fails', () => {
      const planFile = plan('decisions.md', '# Plan\n\n## Decisions to confirm\n- A or B?\n\n## GSTACK REVIEW REPORT\n');
      expect(() => assertNoPlanFileDecisions({ ...base, outcome: 'plan_ready', planFile } as PlanSkillObservation, planFileHasDecisionsSection))
        .toThrow('not written to the plan as a substitute');
    });
    test('a plan_ready plan file without ## Decisions passes, and asked runs are not checked', () => {
      const planFile = plan('clean.md', '# Plan\n\n## Approach\nShip it.\n\n## GSTACK REVIEW REPORT\n');
      expect(() => assertNoPlanFileDecisions({ ...base, outcome: 'plan_ready', planFile } as PlanSkillObservation, planFileHasDecisionsSection)).not.toThrow();
      expect(() => assertNoPlanFileDecisions({ ...base, outcome: 'asked' } as PlanSkillObservation, planFileHasDecisionsSection)).not.toThrow();
    });
  });
}
