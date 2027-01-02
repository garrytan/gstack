import {expect, test} from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {ALL_HOST_CONFIGS} from '../hosts';
import {HOST_PATHS, type TemplateContext} from '../scripts/resolvers/types';
import {generatePreambleBash} from '../scripts/resolvers/preamble/generate-preamble-bash';
import {generatePlanModeInfo} from '../scripts/resolvers/preamble/generate-completion-status';
import {generateDesignHardRules} from '../scripts/resolvers/design';
import {E2E_TOUCHFILES, LLM_JUDGE_TOUCHFILES, selectTests} from './helpers/touchfiles';

const root = path.resolve(import.meta.dir, '..');
function context(skillName: string, host: typeof ALL_HOST_CONFIGS[number]): TemplateContext {
  return {skillName, tmplPath: `${skillName}/SKILL.md.tmpl`, host: host.name,
    paths: HOST_PATHS[host.name]!, preambleTier: 3, interactive: true};
}

test('planning and review skills share one preamble entry and plan-mode starting point', () => {
  for (const host of ALL_HOST_CONFIGS) for (const skill of ['plan-design-review', 'plan-ceo-review', 'plan-devex-review', 'ship', 'review']) {
    const ctx = context(skill, host);
    const entry = generatePreambleBash(ctx);
    if (host.name === 'claude') expect(entry).toStartWith(`## Preamble (run first)\n\n!\`${ctx.paths.binDir}/gstack-skill-load start --skill "${skill}"`);
    else expect(entry.startsWith('## Preamble (run first)\n\n```bash')).toBe(true);
    if (host.capabilities.planMode) expect(generatePlanModeInfo(ctx)).toContain('starting from Step 0;');
    else expect(generatePlanModeInfo(ctx)).toBe('');
    expect(generatePreambleBash(ctx)).not.toContain('Before the command below');
  }
});

test('the design rules nest inside /plan-design-review without changing other skills heading levels', () => {
  const host = ALL_HOST_CONFIGS[0]!;
  expect(generateDesignHardRules(context('plan-design-review', host)).startsWith('#### Design Hard Rules\n')).toBe(true);
  for (const skill of ['design-review', 'design-consultation', 'design-html']) {
    expect(generateDesignHardRules(context(skill, host)).startsWith('### Design Hard Rules\n')).toBe(true);
  }
});

test('new regression and changed preamble sources select all Design and Eng owners', () => {
  for (const map of [E2E_TOUCHFILES, LLM_JUDGE_TOUCHFILES]) {
    const affected = selectTests(['plan-design-review/SKILL.md.tmpl', 'plan-eng-review/SKILL.md.tmpl'], map, []).selected;
    for (const source of ['scripts/resolvers/preamble/generate-preamble-bash.ts', 'scripts/resolvers/preamble/generate-completion-status.ts']) {
      const selected = selectTests([source], map, []).selected;
      for (const owner of affected) expect(selected).toContain(owner);
    }
  }
});

