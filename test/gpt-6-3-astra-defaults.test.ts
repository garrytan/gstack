import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { newestModel } from '../lib/model-families';
import { catalogEntry, escalationCatalogEntry } from '../lib/model-catalog';
import { modelsMain } from '../lib/model-policy-cli';
import { selectCrossFamilyReviewers } from '../lib/agent-model';
import { expandModelAlias, familyConflict, modelFamily } from '../lib/outside-voice-runner';
import { CYBER_RETRIES } from '../lib/review-pass';
import { knownVisualJudgeFamily, recommendedVisualJudges } from '../lib/first-use-visual-gate';
import { currentReplacement, hasPricing, pricingRow } from '../lib/pricing';
import { CODEX_FRONTIER_MODEL } from '../scripts/resolvers/constants';
import {
  resolveCodexGenerationModel,
  resolveCodexPlanReviewModel,
  resolveCodexRuntimeModel,
} from '../scripts/resolve-codex-generation-model';
import { resolveModel } from '../scripts/models';
import { generateModelOverlay } from '../scripts/resolvers/model-overlay';
import { loadLoadouts, rungFor } from '../scripts/modules';
import { DEFAULT_CODEX_FALLBACK_MODEL } from '../crew/lib/crew-local-spend';
import type { TemplateContext } from '../scripts/resolvers/types';

const ROOT = path.resolve(import.meta.dir, '..');
const temps: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('OpenAI frontier default resolution (openai/gpt-6.3-astra)', () => {
  test('catalog, family table, and escalation default to gpt-6.3-astra without touching other families', () => {
    expect(newestModel('astra')).toBe('gpt-6.3-astra');
    expect(newestModel('astra')).not.toBe('gpt-6.2-astra');

    expect(catalogEntry('openai', 'frontier').model).toBe('gpt-6.3-astra');
    expect(escalationCatalogEntry('astra').modelId).toBe('gpt-6.3-astra');

    // Non-Astra seats stay untouched.
    expect(newestModel('carbon')).toBe('gemini-4-carbon');
    expect(newestModel('neon')).toBe('gemini-4-neon');
    expect(newestModel('opus')).toBe('claude-opus-5-6');
    expect(newestModel('fable')).toBe('claude-fable-5-2');
    expect(newestModel('sol')).toBe('gpt-6.2-sol');
    expect(catalogEntry('openai', 'smart').model).toBe('gpt-6.2-sol');
  });

  test('gstack-models resolves openai/gpt-6.3-astra across plan-review, agent, ux_design, and escalation roles', () => {
    const dir = makeTempDir('gstack-astra-models-');
    const env = {
      HOME: dir,
      CODEX_HOME: path.join(dir, '.codex'),
      GSTACK_STATE_ROOT: path.join(dir, 'state'),
      GSTACK_PREFERENCES_FILE: path.join(dir, 'preferences.yaml'),
    };

    const planReview = modelsMain(['resolve', '--role', 'plan-review', '--provider', 'openai', '--json'], env, 'linux', dir);
    expect(planReview.code, planReview.stderr).toBe(0);
    const planDoc = JSON.parse(planReview.stdout);
    expect(planDoc.selections[0].requestedModel).toBe('gpt-6.3-astra');
    expect(planDoc.selections[0].requestedModel).not.toBe('gpt-6.2-astra');

    const agent = modelsMain(['resolve', '--role', 'agent', '--request', 'astra', '--json'], env, 'linux', dir);
    expect(agent.code, agent.stderr).toBe(0);
    const agentDoc = JSON.parse(agent.stdout);
    expect(agentDoc.agent.id).toBe('openai/gpt-6.3-astra');

    const uxDesign = modelsMain(['resolve', '--role', 'ux_design', '--request', 'fable', '--json'], env, 'linux', dir);
    expect(uxDesign.code, uxDesign.stderr).toBe(0);
    const uxDoc = JSON.parse(uxDesign.stdout);
    expect(uxDoc.ux_design.crossFamilyReview.primary).toBe('openai/gpt-6.3-astra');
    expect(uxDoc.ux_design.crossFamilyReview.recommended).toEqual(['openai/gpt-6.3-astra', 'google/gemini-4-neon']);
    expect(uxDoc.ux_design.crossFamilyReview.recommended).not.toContain('openai/gpt-6.2-astra');

    expect(selectCrossFamilyReviewers('anthropic', 'claude-fable-5-2').primary).toBe('openai/gpt-6.3-astra');
    expect(selectCrossFamilyReviewers('google', 'gemini-4-neon').recommended).toContain('openai/gpt-6.3-astra');

    const escalation = modelsMain(
      ['resolve', '--role', 'escalation', '--providers', 'anthropic,openai,google', '--json'],
      env,
      'linux',
      dir,
    );
    expect(escalation.code, escalation.stderr).toBe(0);
    const escDoc = JSON.parse(escalation.stdout);
    expect(escDoc.escalation.review_model_id).toBe('openai/gpt-6.3-astra');
    expect(escDoc.escalation.audit_model_ids).toEqual([
      'anthropic/claude-fable-5-2',
      'openai/gpt-6.3-astra',
      'google/gemini-4-carbon',
    ]);
    expect(escDoc.escalation.audit_model_ids).not.toContain('openai/gpt-6.2-astra');
  });

  test('review, autoplan outside-voice, and Codex defaults resolve gpt-6.3-astra and never silently regress to gpt-6.2-astra', () => {
    const dir = makeTempDir('gstack-astra-codex-');
    const emptyCodex = path.join(dir, '.codex');
    fs.mkdirSync(emptyCodex, { recursive: true });
    const env = { HOME: dir, CODEX_HOME: emptyCodex, GSTACK_STATE_ROOT: path.join(dir, 'state') };

    expect(CODEX_FRONTIER_MODEL).toBe('gpt-6.3-astra');
    expect(resolveCodexRuntimeModel({ kind: 'exec', codexHome: emptyCodex, home: dir, env }).model).toBe('gpt-6.3-astra');
    expect(resolveCodexRuntimeModel({ kind: 'review', codexHome: emptyCodex, home: dir, env }).model).toBe('gpt-6.3-astra');
    expect(resolveCodexPlanReviewModel({ kind: 'exec', codexHome: emptyCodex, home: dir, env, cwd: dir }).model).toBe('gpt-6.3-astra');

    const gen = resolveCodexGenerationModel({ codexHome: emptyCodex, home: dir });
    expect(gen.model).toBe('gpt-6-astra');
    expect(gen.source).toBe('default (gpt-6.3-astra)');

    expect(expandModelAlias('astra')).toBe('gpt-6.3-astra');
    expect(expandModelAlias('openai/astra')).toBe('openai/gpt-6.3-astra');
    expect(modelFamily('openai/gpt-6.3-astra')).toBe('openai');
    expect(familyConflict('openai/gpt-6.3-astra', 'anthropic/claude-opus-5-5')).toBeUndefined();
    expect(familyConflict('openai/gpt-6.3-astra', 'openai/gpt-6.2-sol')).toBeDefined();

    const retryOpus = CYBER_RETRIES.find(r => r.name === 'opus-read-only');
    expect(retryOpus?.model.model_id).toBe('anthropic/claude-opus-5-6');
    expect(CYBER_RETRIES.some(r => /astra|sol/i.test(r.name) || /^openai\//i.test(r.model.model_id))).toBe(false);
  });

  test('visual-gate defaults recommend openai/gpt-6.3-astra while still recognizing prior Astra IDs', () => {
    expect(recommendedVisualJudges('anthropic')).toEqual(['google/gemini-4-carbon', 'openai/gpt-6.3-astra']);
    expect(recommendedVisualJudges('google')).toEqual(['anthropic/claude-opus-5-6', 'openai/gpt-6.3-astra']);
    expect(recommendedVisualJudges('openai')).toEqual(['google/gemini-4-carbon', 'anthropic/claude-opus-5-6']);

    expect(knownVisualJudgeFamily('openai/gpt-6.3-astra')).toBe('openai');
    expect(knownVisualJudgeFamily('openrouter/openai/gpt-6.3-astra')).toBe('openai');
    // Historical receipts naming gpt-6.2-astra remain recognized.
    expect(knownVisualJudgeFamily('openai/gpt-6.2-astra')).toBe('openai');
  });

  test('overlay, loadout rung, pricing, spend fallback, and factory guidance cover gpt-6.3-astra and retain gpt-6.2-astra compatibility', () => {
    const resolvedOverlay = resolveModel('gpt-6.3-astra');
    expect(resolvedOverlay).toBe('gpt-6-astra');
    expect(resolveModel('gpt-6.3-astra-2026-12-11')).toBe('gpt-6-astra');
    const overlayCtx: TemplateContext = {
      skillName: 'review',
      tmplPath: 'review/SKILL.md.tmpl',
      host: 'codex',
      paths: {
        skillRoot: '$GSTACK_ROOT',
        localSkillRoot: '.agents/skills/gstack',
        binDir: '$GSTACK_BIN',
        browseDir: '$GSTACK_BROWSE',
        designDir: '$GSTACK_DESIGN',
        makePdfDir: '$GSTACK_MAKE_PDF',
      },
      preambleTier: 3,
      model: resolvedOverlay!,
    };
    const overlayText = generateModelOverlay(overlayCtx);
    expect(overlayText).toContain('Model-Specific Behavioral Patch (gpt-6-astra)');
    expect(overlayText).toContain('Prefer decisive execution once scope is clear');
    expect(overlayText).not.toContain('{{INHERIT:');

    const loadouts = loadLoadouts();
    expect(rungFor(loadouts, 'gpt-6.3-astra')).toBe('frontier');
    expect(rungFor(loadouts, 'gpt-6.2-astra')).toBe('frontier');

    expect(hasPricing('gpt-6.3-astra')).toBe(true);
    expect(pricingRow('openai/gpt-6.3-astra')).toMatchObject({
      input_per_mtok: 8,
      output_per_mtok: 40,
      cached_input_per_mtok: 0.4,
    });
    expect(hasPricing('gpt-6.2-astra')).toBe(true);
    expect(currentReplacement('gpt-6.2-astra')).toBe('gpt-6.3-astra');
    expect(currentReplacement('gpt-6.2-astra', '2026-12-22')).toBeNull();
    expect(currentReplacement('gpt-6.3-astra')).toBeNull();
    expect(DEFAULT_CODEX_FALLBACK_MODEL).toBe('gpt-6.3-astra');

    // factory.md links to docs/first-use-check.md and docs/model-policy.md without hardcoding model IDs.
    const firstUseDoc = fs.readFileSync(path.join(ROOT, 'docs', 'first-use-check.md'), 'utf8');
    expect(firstUseDoc).toContain('gpt-6.3-astra');
    expect(firstUseDoc).not.toContain('gpt-6.2-astra');
    const factoryMd = fs.readFileSync(path.join(ROOT, 'capy', 'skill', 'gstack', 'factory.md'), 'utf8');
    expect(factoryMd).toContain('docs/first-use-check.md');
    expect(factoryMd).not.toContain('gpt-6.2-astra');
    expect(factoryMd).not.toContain('gpt-6.3-astra');
  });
});
