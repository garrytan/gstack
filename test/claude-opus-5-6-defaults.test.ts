import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FRONTIER_MODELS, newestModel } from '../lib/model-families';
import { catalogEntry } from '../lib/model-catalog';
import { modelsMain } from '../lib/model-policy-cli';
import { parseAgentModel, selectCrossFamilyReviewers } from '../lib/agent-model';
import { expandModelAlias, familyConflict, modelFamily } from '../lib/outside-voice-runner';
import { outsideProvenance, outsideVoiceProblem, sameFamily } from '../lib/outside-voice-record';
import { CYBER_RETRIES } from '../lib/review-pass';
import { DEFAULT_SHADOW_MODEL } from '../lib/autoplan-shadow';
import { EXACT_DEFAULT_MODEL } from '../lib/context-bill';
import { recommendedVisualJudges } from '../lib/first-use-visual-gate';
import { currentReplacement, hasPricing, pricingRow } from '../lib/pricing';
import { resolveModel } from '../scripts/models';
import { loadLoadouts, rungFor } from '../scripts/modules';
import { DEFAULT_CLAUDE_FALLBACK_MODEL } from '../crew/lib/crew-local-spend';

const temps: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Anthropic Opus default resolution (anthropic/claude-opus-5-6)', () => {
  test('family table, catalog, frontier list, shadow, exact bill, and spend fallback resolve claude-opus-5-6 without touching other families', () => {
    expect(newestModel('opus')).toBe('claude-opus-5-6');
    expect(newestModel('opus')).not.toBe('claude-opus-5-5');
    expect(FRONTIER_MODELS).toEqual(['claude-opus-5-6', 'gemini-4-neon']);

    expect(catalogEntry('anthropic', 'smart').model).toBe('claude-opus-5-6');
    expect(DEFAULT_SHADOW_MODEL).toBe('claude-opus-5-6');
    expect(EXACT_DEFAULT_MODEL).toBe('claude-opus-5-6');
    expect(DEFAULT_CLAUDE_FALLBACK_MODEL).toBe('claude-opus-5-6');

    // Non-Opus slots remain untouched.
    expect(newestModel('fable')).toBe('claude-fable-5-2');
    expect(newestModel('sonnet')).toBe('claude-sonnet-5-6');
    expect(newestModel('haiku')).toBe('claude-haiku-5-5');
    expect(newestModel('astra')).toBe('gpt-6.3-astra');
    expect(newestModel('sol')).toBe('gpt-6.2-sol');
    expect(newestModel('neon')).toBe('gemini-4-neon');
    expect(newestModel('carbon')).toBe('gemini-4-carbon');
    expect(newestModel('particle')).toBe('particle-1');
  });

  test('active routing, cross-family reviewers, Step 11 cyber_policy retry, and visual-gate defaults resolve anthropic/claude-opus-5-6 with zero silent downgrade', () => {
    const dir = makeTempDir('gstack-opus-models-');
    const env = {
      HOME: dir,
      CODEX_HOME: path.join(dir, '.codex'),
      GSTACK_STATE_ROOT: path.join(dir, 'state'),
      GSTACK_PREFERENCES_FILE: path.join(dir, 'preferences.yaml'),
    };

    expect(parseAgentModel('opus')).toEqual({
      kind: 'model',
      provider: 'anthropic',
      model: 'claude-opus-5-6',
      family: 'opus',
    });

    const agent = modelsMain(['resolve', '--role', 'agent', '--request', 'opus', '--json'], env, 'linux', dir);
    expect(agent.code, agent.stderr).toBe(0);
    expect(JSON.parse(agent.stdout).agent.id).toBe('anthropic/claude-opus-5-6');

    const googleReview = selectCrossFamilyReviewers('google', 'gemini-4-neon');
    expect(googleReview.primary).toBe('anthropic/claude-opus-5-6');
    expect(googleReview.recommended).toEqual(['anthropic/claude-opus-5-6', 'openai/gpt-6.3-astra']);
    expect(googleReview.recommended).not.toContain('anthropic/claude-opus-5-5');

    expect(expandModelAlias('opus')).toBe('claude-opus-5-6');
    expect(expandModelAlias('anthropic/opus')).toBe('anthropic/claude-opus-5-6');

    const retryOpus = CYBER_RETRIES.find(r => r.name === 'opus-read-only');
    expect(retryOpus?.model).toEqual({ model_id: 'anthropic/claude-opus-5-6', reasoning_mode: 'high' });

    expect(recommendedVisualJudges('google')).toEqual(['anthropic/claude-opus-5-6', 'openai/gpt-6.3-astra']);
    expect(recommendedVisualJudges('openai')).toEqual(['google/gemini-4-carbon', 'anthropic/claude-opus-5-6']);
  });

  test('outside-voice validators, overlays, loadouts, and pricing accept anthropic/claude-opus-5-6 while keeping historical claude-opus-5-5 records valid', () => {
    expect(modelFamily('anthropic/claude-opus-5-6')).toBe('anthropic');
    expect(modelFamily('anthropic/claude-opus-5-5')).toBe('anthropic');
    expect(familyConflict('anthropic/claude-opus-5-6', 'google/gemini-4-neon')).toBeUndefined();
    expect(familyConflict('anthropic/claude-opus-5-6', 'anthropic/claude-opus-5-5')).toBeDefined();

    const activeProv = outsideProvenance({
      provider: 'anthropic',
      model: 'anthropic/claude-opus-5-6',
      nativeModel: 'google/gemini-4-neon',
      output: 'OUTSIDE_STATUS: completed provider=anthropic model=anthropic/claude-opus-5-6',
    });
    expect(activeProv).toMatchObject({ provider: 'anthropic', model: 'anthropic/claude-opus-5-6', family: 'anthropic', native_family: 'google' });
    expect(sameFamily(activeProv!)).toBeUndefined();
    expect(outsideVoiceProblem({ status: 'completed', provider: 'anthropic', model: 'anthropic/claude-opus-5-6', family: 'anthropic', native_family: 'google' })).toBeUndefined();

    // Historical Opus 5.5 outside-voice records remain accepted without rewriting history.
    expect(outsideVoiceProblem({ status: 'completed', provider: 'anthropic', model: 'anthropic/claude-opus-5-5', family: 'anthropic', native_family: 'google' })).toBeUndefined();

    expect(resolveModel('claude-opus-5-6')).toBe('claude');
    expect(resolveModel('claude-opus-5-5')).toBe('claude');
    const loadouts = loadLoadouts();
    expect(rungFor(loadouts, 'claude-opus-5-6')).toBe('strong');
    expect(rungFor(loadouts, 'claude-opus-5-5')).toBe('strong');

    expect(hasPricing('claude-opus-5-6')).toBe(true);
    expect(pricingRow('anthropic/claude-opus-5-6')).toMatchObject({
      input_per_mtok: 4,
      output_per_mtok: 20,
      cached_input_per_mtok: 0.2,
    });
    expect(hasPricing('claude-opus-5-5')).toBe(true);
    expect(currentReplacement('claude-opus-5-6')).toBeNull();
    expect(currentReplacement('claude-opus-5-5')).toBe('claude-opus-5-6');
    expect(currentReplacement('claude-opus-5-5', '2026-12-22')).toBeNull();
    expect(currentReplacement('claude-opus-4-7')).toBe('claude-opus-5-6');
  });
});
