/**
 * Task-class model routing defaults across first-party routing guidance,
 * model-policy helpers, escalation classifier, and local Codex worker policy.
 *
 * Covers the 5 routing control cases:
 *   1. Capy engineering threads, bounded bugs, and production reviews -> google/gemini-4-neon (xhigh), with anthropic/claude-opus-5-5 solely for Step 11 cross-family outside-voice and cyber_policy retry (no automatic GPT-6.3 Astra selection or silent Astra/Sol fallback)
 *   2. Explicit local Codex host (gstack-crew --harness codex) pins high effort when Codex host is available
 *   3. Explicit local Codex host unavailable -> fails closed with HARNESS_NOT_FOUND; policy keeps existing route and notes host gap
 *   4. Hard problem -> complementary parallel split (implementer vs independent breaker, no duplicate implementations)
 *   5. Specialist/UX, family-independent /gstack-ship review, and frozen/eval-subject controls stay untouched
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  isCrossFamilyReviewer,
  resolveAgentModel,
  resolveUxDesignModel,
  selectCrossFamilyReviewers,
} from '../lib/agent-model';
import { classifyEscalation } from '../lib/model-escalation';
import { modelsMain } from '../lib/model-policy-cli';
import { familyConflict } from '../lib/outside-voice-runner';
import {
  DEFAULT_CODEX_LANE_EFFORT,
  buildLaunchSpec,
  resolveCodexCommand,
  validateCodexLaneEffort,
} from '../crew/lib/crew-local-policy';
import { CrewValidationError } from '../crew/lib/crew-local-types';

const ROOT = path.resolve(import.meta.dir, '..');
const temps: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

function readDoc(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function readFlat(rel: string): string {
  return readDoc(rel).replace(/\s+/g, ' ');
}

function envFor(base: string, extra: Record<string, string> = {}): Record<string, string> {
  const state = path.join(base, 'state');
  fs.mkdirSync(state, { recursive: true });
  return {
    HOME: base,
    GSTACK_STATE_ROOT: state,
    ...extra,
  };
}

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('task-class model routing defaults — 5 control cases', () => {
  test('1. routine Capy work stays on google/gemini-4-neon (xhigh) without spurious escalation', () => {
    const base = makeTempDir('gstack-routing-routine-');
    const prefs = path.join(base, 'preferences.yaml');
    fs.writeFileSync(prefs, 'agent_model: google/gemini-4-neon\n');
    const env = envFor(base, {
      GSTACK_PREFERENCES_FILE: prefs,
      GSTACK_CAPY: '1',
      GSTACK_AUTO_ESCALATE: 'on',
    });

    const resolved = resolveAgentModel({ env });
    expect(resolved).toMatchObject({
      role: 'agent',
      status: 'selected',
      id: 'google/gemini-4-neon',
      provider: 'google',
      model: 'gemini-4-neon',
    });

    const cli = modelsMain(['resolve', '--role', 'agent', '--json'], env, process.platform, base);
    expect(cli.code, cli.stderr).toBe(0);
    expect(JSON.parse(cli.stdout).agent.id).toBe('google/gemini-4-neon');

    // Routine code diff does not trigger hard-task escalation.
    const esc = classifyEscalation({ paths: ['lib/helper.ts', 'test/helper.test.ts'] }, { env });
    expect(esc.escalate).toBe(false);
    expect(esc.reason).toBe('no_escalation_trigger');

    for (const rel of [
      'docs/model-policy.md',
      'capy/skill/gstack/captain.md',
      'capy/skill/gstack/lane-card.md',
      'crew/docs/captain.md',
    ]) {
      const text = readDoc(rel);
      expect(text, rel).toContain('google/gemini-4-neon');
      expect(text, rel).toContain('xhigh');
      expect(text, rel).toContain('anthropic/claude-opus-5-5');
      expect(text, rel).toContain('COLLECT_SAME_FAMILY');
      expect(text, rel).toContain('cyber_policy');
      expect(text, rel).toContain('specialist');
      expect(text, rel).toContain('red-team');
      expect(text, rel).toContain('adversarial-native');
      expect(text, rel).toContain('targeted');
      expect(text, rel).toContain('Step 14.5');
      const flat = readFlat(rel);
      expect(flat, rel).not.toMatch(/bounded bugs? with a clear(?: reproducing)? test (?:use|route to) `?openai\/gpt-6\.3-astra/i);
      expect(flat, rel).not.toMatch(/pairing Astra\+Neon|pair Astra and Neon|running Astra and Neon in parallel|split Astra\+Neon/i);
    }
    for (const rel of [
      'docs/model-policy.md',
      'capy/skill/gstack/captain.md',
      'capy/skill/gstack/lane-card.md',
      'crew/docs/captain.md',
    ]) {
      expect(readDoc(rel), rel).toMatch(/routine Capy/i);
    }
    // factory.md and SKILL.md delegate model routing to docs/model-policy.md via gstack-models resolve
    // rather than duplicating model IDs inline.
    for (const rel of ['capy/skill/gstack/factory.md', 'capy/skill/gstack/SKILL.md']) {
      const delegated = readDoc(rel);
      expect(delegated, rel).toContain('gstack-models resolve --role agent');
      expect(delegated, rel).toContain('docs/model-policy.md');
      expect(delegated, rel).not.toMatch(/google\/gemini-4-neon|anthropic\/claude-opus-5-5|anthropic\/claude-fable-5-2|gemini-4-carbon|GPT-6\.3 Astra/);
    }
  });

  test('2. explicit local Codex host uses requested model at high effort when Codex host is available, and Capy docs remove automatic Astra routing', () => {
    const base = makeTempDir('gstack-routing-codex-ok-');
    const worktree = path.join(base, 'wt');
    fs.mkdirSync(worktree, { recursive: true });

    expect(DEFAULT_CODEX_LANE_EFFORT).toBe('high');
    expect(validateCodexLaneEffort(undefined)).toBe('high');
    expect(() => validateCodexLaneEffort('persistent')).toThrow(/persistent/i);

    const spec = buildLaunchSpec({
      harness: 'codex',
      laneId: 'bounded-bug-fix',
      worktree,
      branch: 'fix/bounded-bug',
      planned: ['lib/example.ts', 'test/example.test.ts'],
      prompt: 'Fix the failing regression test in test/example.test.ts.',
      spendCapUsd: 10,
      model: 'gpt-6.3-astra',
      env: {
        ...process.env,
        HOME: base,
        CODEX_HOME: path.join(base, '.codex'),
        GSTACK_CODEX_BIN: process.execPath,
      },
    });
    expect(spec.harness).toBe('codex');
    expect(spec.command).toBe(process.execPath);
    expect(spec.args).toContain('--model=gpt-6.3-astra');
    expect(spec.args).toContain('model_reasoning_effort="high"');

    for (const rel of [
      'docs/model-policy.md',
      'capy/skill/gstack/SKILL.md',
      'crew/docs/captain.md',
    ]) {
      const text = readDoc(rel);
      expect(text, rel).toMatch(/execution host|host, not just a model label/i);
    }
    for (const rel of [
      'capy/skill/gstack/factory.md',
      'capy/skill/gstack/captain.md',
      'capy/skill/gstack/lane-card.md',
      'capy/skill/gstack/SKILL.md',
    ]) {
      expect(readDoc(rel), rel).not.toContain('openai/gpt-6.3-astra');
    }
    expect(readDoc('docs/captain-without-capy.md')).toContain('model-policy.md#task-class-routing-defaults');
  });

  test('3. unavailable local Codex host fails closed and policy keeps existing route and notes host gap', () => {
    const base = makeTempDir('gstack-routing-codex-missing-');
    const emptyBin = path.join(base, 'empty-bin');
    const worktree = path.join(base, 'wt');
    fs.mkdirSync(emptyBin, { recursive: true });
    fs.mkdirSync(worktree, { recursive: true });

    const missingEnv: NodeJS.ProcessEnv = {
      HOME: base,
      PATH: emptyBin,
      Path: emptyBin,
    };
    expect(resolveCodexCommand(missingEnv)).toBeNull();

    let caught: unknown;
    try {
      buildLaunchSpec({
        harness: 'codex',
        laneId: 'bounded-bug-fix',
        worktree,
        branch: 'fix/bounded-bug',
        planned: ['lib/example.ts'],
        prompt: 'Fix the failing test.',
        spendCapUsd: 10,
        model: 'gpt-6.3-astra',
        env: missingEnv,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(CrewValidationError);
    expect((caught as CrewValidationError).code).toBe('HARNESS_NOT_FOUND');

    // Existing Capy default route stays intact when Codex CLI is absent.
    const prefs = path.join(base, 'preferences.yaml');
    fs.writeFileSync(prefs, 'agent_model: google/gemini-4-neon\n');
    const fallbackAgent = resolveAgentModel({ env: envFor(base, { GSTACK_PREFERENCES_FILE: prefs }) });
    expect(fallbackAgent.id).toBe('google/gemini-4-neon');

    for (const rel of [
      'docs/model-policy.md',
      'crew/docs/captain.md',
    ]) {
      const text = readFlat(rel);
      expect(text, rel).toMatch(/keep the (?:applicable )?existing route/i);
      expect(text, rel).toMatch(/note the host gap/i);
    }
  });

  test('4. hard problems use complementary parallel split (implementer vs independent breaker, zero duplicate implementations) and preserve escalation rules', () => {
    const base = makeTempDir('gstack-routing-hard-');
    const env = envFor(base, {
      GSTACK_CAPY: '1',
      GSTACK_AUTO_ESCALATE: 'on',
    });

    // Astra and Neon are cross-family complementary partners.
    expect(isCrossFamilyReviewer('openai/gpt-6.3-astra', 'google/gemini-4-neon')).toBe(true);
    expect(isCrossFamilyReviewer('google/gemini-4-neon', 'openai/gpt-6.3-astra')).toBe(true);

    // Hard-task preflight and escalation rules stay intact.
    const esc = classifyEscalation(
      { tags: ['hard'], providers: ['anthropic', 'openai', 'google'] },
      { env },
    );
    expect(esc).toMatchObject({
      escalate: true,
      tier: 'tier1_preflight',
      tag: 'escalated:hard',
      audit_model_ids: ['anthropic/claude-fable-5-2', 'openai/gpt-6.3-astra', 'google/gemini-4-carbon'],
      build_model_id: 'anthropic/claude-fable-5-2',
      parallel_slice_model_id: 'google/gemini-4-neon',
      parallel_slice_reasoning: 'xhigh',
      review_model_id: 'openai/gpt-6.3-astra',
      review_cross_family: true,
      cap_usd: null,
      audit_budget_usd: null,
      max_hops: null,
    });
    const escCapped = classifyEscalation(
      { tags: ['hard'], capUsd: 75, providers: ['anthropic', 'openai', 'google'] },
      { env },
    );
    expect(escCapped.cap_usd).toBe(75);

    for (const rel of [
      'docs/model-policy.md',
      'capy/skill/gstack/captain.md',
      'capy/skill/gstack/lane-card.md',
      'crew/docs/captain.md',
    ]) {
      const text = readDoc(rel);
      expect(text, rel).toMatch(/duplicate implementations/i);
      expect(text, rel).toMatch(/break it|independent breaker/i);
      expect(text, rel).toMatch(/mid-run/i);
    }
  });

  test('5. UX/UI specialist, family-independent /gstack-ship review, cross-modal judges, and frozen/eval-subject controls stay untouched', () => {
    const base = makeTempDir('gstack-routing-controls-');
    const prefs = path.join(base, 'preferences.yaml');
    fs.writeFileSync(prefs, 'agent_model: google/gemini-4-neon\nux_design_model: fable\n');
    const env = envFor(base, {
      GSTACK_PREFERENCES_FILE: prefs,
      GSTACK_CAPY: '1',
      GSTACK_AUTO_ESCALATE: 'on',
    });

    // UX/UI specialist role resolves claude-fable-5-2 with non-Anthropic cross-family reviewers.
    const ux = resolveUxDesignModel({ env });
    expect(ux.id).toBe('anthropic/claude-fable-5-2');
    expect(ux.crossFamilyReview.excludedFamily).toBe('anthropic');
    expect(ux.crossFamilyReview.allowedFamilies).toEqual(['openai', 'google']);
    expect(selectCrossFamilyReviewers('anthropic', 'claude-fable-5-2').recommended).toEqual([
      'openai/gpt-6.3-astra',
      'google/gemini-4-neon',
    ]);

    // Family-independent /gstack-ship cross-family review firewall stays enforced.
    expect(familyConflict('google/gemini-4-neon', 'google/gemini-4-neon')).toBeDefined();
    expect(familyConflict('google/gemini-4-neon', 'openai/gpt-6.3-astra')).toBeUndefined();
    expect(familyConflict('anthropic/claude-fable-5-2', 'anthropic/claude-opus-5-5')).toBeDefined();
    expect(familyConflict('openai/gpt-6.3-astra', 'openai/gpt-6.2-sol')).toBeDefined();

    // Eval subjects stay strictly immune even on P0/mission-critical tags.
    const evalFlag = classifyEscalation({ tags: ['p0'], evalSubject: true }, { env });
    expect(evalFlag.escalate).toBe(false);
    expect(evalFlag.reason).toBe('eval_subject_immune');
    const evalEnv = classifyEscalation({ tags: ['p0'] }, { env: { ...env, EVALS_RUN_ID: 'eval-123' } });
    expect(evalEnv.escalate).toBe(false);
    expect(evalEnv.reason).toBe('eval_subject_immune');

    // Cross-modal eval judge rules in docs/model-policy.md stay untouched.
    const policyDoc = readDoc('docs/model-policy.md');
    expect(policyDoc).toContain('## Cross-modal evaluation judges');
    expect(policyDoc).toContain('google/gemini-4-carbon');
    expect(policyDoc).toContain('openai/gpt-6.3-astra');
    expect(policyDoc).toContain('anthropic/claude-opus-5-5');
  });

  test('updated public routing docs stay 100% generic (no internal rule numbers or ticket/crew codes)', () => {
    const strictFiles = [
      'docs/model-policy.md',
      'capy/skill/gstack/factory.md',
      'capy/skill/gstack/captain.md',
      'capy/skill/gstack/lane-card.md',
      'docs/captain-without-capy.md',
    ];
    for (const rel of strictFiles) {
      const text = readDoc(rel);
      expect(text, rel).not.toMatch(/\bR\d{1,3}\b/);
      expect(text, rel).not.toMatch(/\b(?:GST|GSTA|GBRA|GEVA|FOUN|HARN|ALPH)-\d+\b/);
    }
    const skillCodexLine = readDoc('capy/skill/gstack/SKILL.md')
      .split(/\r?\n/)
      .find(l => l.includes('Codex is an execution host'));
    expect(skillCodexLine).toBeDefined();
    expect(skillCodexLine!).not.toMatch(/\bR\d{1,3}\b/);
    expect(skillCodexLine!).not.toMatch(/\b(?:GST|GSTA|GBRA|GEVA|FOUN|HARN|ALPH)-\d+\b/);

    const crewCaptainDoc = readDoc('crew/docs/captain.md');
    const routingStart = crewCaptainDoc.indexOf('- **Task-class routing and complementary parallel work.**');
    expect(routingStart).toBeGreaterThan(-1);
    const routingBullet = crewCaptainDoc.slice(routingStart, crewCaptainDoc.indexOf('\n## ', routingStart));
    expect(routingBullet).not.toMatch(/\bR\d{1,3}\b/);
    expect(routingBullet).not.toMatch(/\b(?:GST|GSTA|GBRA|GEVA|FOUN|HARN|ALPH)-\d+\b/);
  });
});
