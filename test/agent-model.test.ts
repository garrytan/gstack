/**
 * The agent role (lib/agent-model.ts, gstack-models resolve --role agent): a
 * user's model preference for gstack's working agents. Pins the value grammar
 * shared with bin/gstack-config, the precedence (request, this machine's
 * config.yaml, the preferences file, host), that a bad agent_model never stops
 * the other roles, the preferences file's parse rules, and the Capy wiring:
 * the session derives the file beside the Drive skill (any wrapper that exports
 * GSTACK_CAPY_WRAPPER_PATH, wrapper 3 included) and --check copies nothing.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  AgentModelError,
  MODEL_FAMILIES,
  authorProviderFamily,
  isCrossFamilyReviewer,
  parseAgentModel,
  readPreferencesFile,
  renderAgentModel,
  renderUxDesignModel,
  resolveAgentModel,
  resolveUxDesignModel,
  selectCrossFamilyReviewers,
} from '../lib/agent-model';
import { MODEL_CATALOG } from '../lib/model-catalog';
import { modelsMain } from '../lib/model-policy-cli';

const REPO = path.resolve(import.meta.dir, '..');
const bases: string[] = [];
afterEach(() => { for (const b of bases.splice(0)) fs.rmSync(b, { recursive: true, force: true }); });
function tmp(): string {
  const b = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-model-')));
  bases.push(b);
  return b;
}
function env(base: string, extra: Record<string, string> = {}): Record<string, string> {
  const root = path.join(base, 'state');
  fs.mkdirSync(root, { recursive: true });
  return { HOME: base, GSTACK_STATE_ROOT: root, ...extra };
}
const setConfig = (e: Record<string, string>, text: string) => fs.writeFileSync(path.join(e.GSTACK_STATE_ROOT, 'config.yaml'), text);
const config = (e: Record<string, string>, args: string[]) => spawnSync(path.join(REPO, 'bin/gstack-config'), args, { encoding: 'utf8', env: { ...process.env, ...e }, timeout: 30_000 });

describe('value grammar', () => {
  test('host, a family and <provider>/<model> parse; anything else is refused', () => {
    expect(parseAgentModel('host')).toEqual({ kind: 'host' });
    expect(parseAgentModel(' opus ')).toEqual({ kind: 'model', provider: 'anthropic', model: 'claude-opus-5-6', family: 'opus' });
    expect(parseAgentModel('OPUS')).toMatchObject({ family: 'opus' });
    expect(parseAgentModel('Host')).toEqual({ kind: 'host' });
    expect(parseAgentModel('openai/gpt-6.1-sol')).toEqual({ kind: 'model', provider: 'openai', model: 'gpt-6.1-sol', family: null });
    expect(parseAgentModel('particle')).toEqual({ kind: 'model', provider: 'particle', model: 'particle-1', family: 'particle' });
    expect(parseAgentModel('particle/particle-1')).toEqual({ kind: 'model', provider: 'particle', model: 'particle-1', family: null });
    expect(authorProviderFamily('particle', 'particle-1')).toBe('deepseek');
    expect(authorProviderFamily(null, 'particle-1')).toBe('deepseek');
    expect(isCrossFamilyReviewer('particle-1', 'anthropic/claude-opus-5-5')).toBe(true);
    expect(isCrossFamilyReviewer('particle-1', 'deepseek/deepseek-v4-pro')).toBe(false);
    for (const bad of ['', 'opux', 'claude-opus-5-5', 'Anthropic/x', 'anthropic/', '/x', 'anthropic/a b', 'anthropic/x\u001b[31m']) expect(parseAgentModel(bad)).toBeNull();
  });

  test('every family the tier catalog also lists names the catalog model, so a catalog bump moves the family too', () => {
    for (const entry of MODEL_CATALOG) {
      const family = MODEL_FAMILIES.find(f => f.provider === entry.provider && entry.model.includes(f.family));
      expect(family?.model, entry.model).toBe(entry.model);
    }
  });

  test('bin/gstack-config accepts and refuses exactly what the resolver does', () => {
    const e = env(tmp());
    for (const value of ['host', 'Host', 'opus', 'OPUS', 'Sol', 'sonnet', 'terra', 'neon', 'particle', 'PARTICLE', 'particle/particle-1', 'carbon', 'CARBON', 'google/gemini-4-carbon', 'gemini/gemini-4-carbon', 'google/gemini-4-carbon-preview', 'anthropic/claude-opus-5-5', 'openai/gpt-6.1-sol', 'opux', 'claude-opus-5-5', 'Anthropic/x', 'anthropic/a b', 'anthropic/']) {
      const r = config(e, ['set', 'agent_model', value]);
      expect(r.status === 0, value + r.stderr).toBe(parseAgentModel(value) !== null);
    }
  });
});

describe('precedence and sources', () => {
  test('host when nothing is set; the preferences file, then config.yaml, then a one-job request win in turn', () => {
    const base = tmp();
    const prefs = path.join(base, 'skill', 'preferences.yaml');
    const e = env(base, { GSTACK_PREFERENCES_FILE: prefs });
    expect(resolveAgentModel({ env: e })).toMatchObject({ status: 'host', id: null, source: { kind: 'default' } });
    fs.mkdirSync(path.dirname(prefs), { recursive: true });
    fs.writeFileSync(prefs, '# my picks\nagent_model: opus\n');
    expect(resolveAgentModel({ env: e })).toMatchObject({ status: 'selected', id: 'anthropic/claude-opus-5-6', family: 'opus', source: { kind: 'preferences', path: prefs } });
    setConfig(e, 'agent_model: openai/gpt-6.1-sol\n');
    expect(resolveAgentModel({ env: e })).toMatchObject({ id: 'openai/gpt-6.1-sol', source: { kind: 'config' }, sources: { config: 'openai/gpt-6.1-sol', preferences: 'opus' } });
    expect(resolveAgentModel({ env: e, request: 'fable' })).toMatchObject({ id: 'anthropic/claude-fable-5-2', source: { kind: 'request', path: null } });
    expect(resolveAgentModel({ env: e, request: 'host' })).toMatchObject({ status: 'host', source: { kind: 'request' } });
  });

  test('a one-job request is never saved, and a local unset falls back to the preferences file', () => {
    const base = tmp();
    const prefs = path.join(base, 'preferences.yaml');
    fs.writeFileSync(prefs, 'agent_model: opus\n');
    const e = env(base, { GSTACK_PREFERENCES_FILE: prefs });
    const r = modelsMain(['resolve', '--role', 'agent', '--request', 'sol'], e);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^agent: openai\/gpt-6\.2-sol \(sol\) - requested for this job, not saved$/m);
    expect(fs.existsSync(path.join(e.GSTACK_STATE_ROOT, 'config.yaml'))).toBe(false);
    expect(fs.readFileSync(prefs, 'utf8')).toBe('agent_model: opus\n');
    expect(config(e, ['set', 'agent_model', 'host']).status).toBe(0);
    expect(resolveAgentModel({ env: e })).toMatchObject({ status: 'host', source: { kind: 'config' } });
    expect(config(e, ['unset', 'agent_model']).status).toBe(0);
    expect(resolveAgentModel({ env: e })).toMatchObject({ id: 'anthropic/claude-opus-5-6', source: { kind: 'preferences' } });
  });

  test('a broken preferences file never blocks a request or this machine\'s config.yaml, and its raw value is never echoed', () => {
    const base = tmp();
    const prefs = path.join(base, 'preferences.yaml');
    fs.writeFileSync(prefs, 'agent_model: opus\nagent_model: sol\n');
    const e = env(base, { GSTACK_PREFERENCES_FILE: prefs });
    expect(() => resolveAgentModel({ env: e })).toThrow(/sets agent_model twice/);
    const requested = resolveAgentModel({ env: e, request: 'sonnet' });
    expect(requested).toMatchObject({ family: 'sonnet', source: { kind: 'request' } });
    expect(requested.warnings.join('\n')).toContain('sets agent_model twice');
    setConfig(e, 'agent_model: opus\n');
    expect(resolveAgentModel({ env: e })).toMatchObject({ family: 'opus', source: { kind: 'config' } });
    fs.writeFileSync(prefs, 'agent_model: x\u001b]0;title\u0007\u009b31m\u202e\n');
    const shown = renderAgentModel(resolveAgentModel({ env: e })).join('\n');
    expect(shown).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/);
  });

  test('an invalid value at the winning source is an error naming the source and the fix, never a silent fallback', () => {
    const e = env(tmp());
    setConfig(e, 'agent_model: opux\n');
    expect(() => resolveAgentModel({ env: e })).toThrow(AgentModelError);
    const r = modelsMain(['resolve', '--role', 'agent', '--json'], e);
    expect(r.code).toBe(1);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ ok: false, agent: null });
    expect(doc.errors[0]).toMatchObject({ reason: 'invalid_agent_model', key: 'agent_model' });
    expect(doc.errors[0].problem).toContain(path.join(e.GSTACK_STATE_ROOT, 'config.yaml'));
  });
});

describe('a bad agent_model never stops the other roles', () => {
  test('plan-review, implementation and eval-arms resolve, and list reports the agent error without failing', () => {
    const base = tmp();
    const e = env(base);
    setConfig(e, 'agent_model: opux\n');
    for (const args of [['resolve', '--role', 'plan-review', '--provider', 'openai'], ['resolve', '--role', 'implementation'], ['resolve', '--role', 'eval-arms']]) {
      const r = modelsMain(args, e, 'linux', base);
      expect(r.code, args.join(' ') + r.stderr).toBe(0);
    }
    const list = modelsMain(['list'], e, 'linux', base);
    expect(list.code).toBe(0);
    expect(list.stdout).toMatch(/^agent: agent_model 'opux' in .* is not a model gstack can use$/m);
    const json = JSON.parse(modelsMain(['list', '--json'], e, 'linux', base).stdout);
    expect(json.ok).toBe(true);
    expect(json.agent.error.reason).toBe('invalid_agent_model');
    expect(json.selections.every((s: { role: string }) => s.role !== 'agent')).toBe(true);
  });

  test('list --json adds a top-level agent block and leaves selections as they were', () => {
    const base = tmp();
    const e = env(base);
    const before = JSON.parse(modelsMain(['list', '--json'], e, 'linux', base).stdout);
    setConfig(e, 'agent_model: opus\n');
    const after = JSON.parse(modelsMain(['list', '--json'], e, 'linux', base).stdout);
    expect(after.selections).toEqual(before.selections);
    expect(after.agent).toMatchObject({ role: 'agent', id: 'anthropic/claude-opus-5-6' });
    expect(after.agent.exemptions.join(' ')).toMatch(/plan-review.*eval-arms/);
  });

  test('usage: --request belongs to the agent role only, and the agent role takes no --provider', () => {
    const e = env(tmp());
    expect(modelsMain(['resolve', '--role', 'implementation', '--request', 'opus'], e).code).toBe(2);
    expect(modelsMain(['resolve', '--role', 'agent', '--provider', 'openai'], e).code).toBe(2);
    expect(modelsMain(['resolve', '--role', 'agent', '--request', 'opux'], e).code).toBe(1);
  });
});

describe('the preferences file', () => {
  test('comments, blanks and quotes are fine; unknown keys and stray lines warn; a second agent_model is an error', () => {
    const f = path.join(tmp(), 'preferences.yaml');
    fs.writeFileSync(f, '# owner preferences\n\nagent_model: "opus"\ntelemetry: on\nnot a pair\n');
    const read = readPreferencesFile(f);
    expect(read.value).toBe('opus');
    expect(read.warnings).toHaveLength(2);
    expect(read.warnings[0]).toContain(":4 sets 'telemetry', which gstack does not read from preferences; ignored");
    expect(read.warnings[1]).toContain(":5 is not a 'key: value' line; ignored");
    fs.writeFileSync(f, 'agent_model: opus\nagent_model: sol\n');
    expect(() => readPreferencesFile(f)).toThrow(/sets agent_model twice/);
  });

  test('the telemetry keys are read by gstack-telemetry-tier, so they pass without a warning', () => {
    const f = path.join(tmp(), 'preferences.yaml');
    fs.writeFileSync(f, 'agent_model: opus\ntelemetry_capy: anonymous\ntelemetry_capy_source: gt\n');
    expect(readPreferencesFile(f)).toEqual({ value: 'opus', warnings: [] });
  });

  test('CRLF line endings, a byte-order mark and a trailing comment still read the value', () => {
    const f = path.join(tmp(), 'preferences.yaml');
    fs.writeFileSync(f, '\ufeff# owner preferences\r\nagent_model: opus   # my pick\r\n');
    expect(readPreferencesFile(f)).toEqual({ value: 'opus', warnings: [] });
  });

  test('a missing file is silent; an oversized file or a directory is ignored with a warning', () => {
    const base = tmp();
    expect(readPreferencesFile(path.join(base, 'absent.yaml'))).toEqual({ value: null, warnings: [] });
    const big = path.join(base, 'big.yaml');
    fs.writeFileSync(big, 'agent_model: opus\n' + '#'.repeat(5000));
    const read = readPreferencesFile(big);
    expect(read.value).toBeNull();
    expect(read.warnings[0]).toContain('over 4096 bytes');
    expect(readPreferencesFile(base).warnings[0]).toContain('is not a file');
  });
});

describe('Capy wiring', () => {
  test('the session derives preferences.yaml beside the Drive skill from the wrapper path, in --check too, and copies nothing', () => {
    const base = tmp();
    const root = path.join(base, 'gstack');
    for (const rel of ['bin/gstack-capy-session', 'bin/gstack-install-verdict.sh']) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.copyFileSync(path.join(REPO, rel), path.join(root, rel));
    }
    fs.writeFileSync(path.join(root, 'bin/gstack-capy-install'), '#!/usr/bin/env bash\necho "PREFS=${GSTACK_PREFERENCES_FILE:-unset}"\necho "gstack: ok 1.0.0 for=none"\n', { mode: 0o755 });
    const skill = path.join(base, 'drive', 'skills', 'gstack');
    fs.mkdirSync(path.join(skill, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(skill, 'preferences.yaml'), 'agent_model: opus\n');
    const before = fs.readdirSync(skill).sort();
    const run = (extra: Record<string, string>) => spawnSync('bash', [path.join(root, 'bin/gstack-capy-session'), '--check', '--root', root, '--for', 'review'],
      { encoding: 'utf8', timeout: 30_000, env: { PATH: process.env.PATH ?? '', HOME: base, ...extra } });
    const r = run({ GSTACK_CAPY_WRAPPER_REV: '3', GSTACK_CAPY_WRAPPER_PATH: path.join(skill, 'scripts', 'install.sh') });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('PREFS=' + path.join(skill, 'preferences.yaml'));
    expect(fs.readdirSync(skill).sort()).toEqual(before);
    expect(run({}).stdout).toContain('PREFS=unset');
    const inCheckout = run({ GSTACK_CAPY_WRAPPER_REV: '3', GSTACK_CAPY_WRAPPER_PATH: path.join(root, 'capy', 'skill', 'gstack', 'scripts', 'install.sh') });
    expect(inCheckout.stdout).toContain('PREFS=unset');
  });
});

describe('ux_design role (alias design) and ux_design_model preference', () => {
  test('bin/gstack-config validates ux_design_model with the same grammar as agent_model', () => {
    const e = env(tmp());
    for (const value of ['host', 'fable', 'FABLE', 'opus', 'neon', 'astra', 'sol', 'carbon', 'google/gemini-4-carbon', 'openrouter/google-gemini-4-carbon', 'anthropic/claude-fable-5-2', 'openai/gpt-6.2-astra', 'fabl', 'claude-fable-5-2', 'anthropic/']) {
      const r = config(e, ['set', 'ux_design_model', value]);
      expect(r.status === 0, value + r.stderr).toBe(parseAgentModel(value) !== null);
    }
    expect(config(e, ['set', 'ux_design_model', 'fable']).status).toBe(0);
    expect(config(e, ['get', 'ux_design_model']).stdout.trim()).toBe('fable');
    expect(config(e, ['unset', 'ux_design_model']).status).toBe(0);
    expect(config(e, ['get', 'ux_design_model']).stdout.trim()).toBe('');
  });

  test('preferences.yaml reads agent_model and ux_design_model without cross-key warnings, and rejects duplicate ux_design_model', () => {
    const f = path.join(tmp(), 'preferences.yaml');
    fs.writeFileSync(f, '# owner preferences\nagent_model: neon\nux_design_model: "fable"   # UI builds\ntelemetry_capy: anonymous\n');
    expect(readPreferencesFile(f)).toEqual({ value: 'neon', warnings: [] });
    expect(readPreferencesFile(f, 'ux_design_model')).toEqual({ value: 'fable', warnings: [] });

    // Existing installs with only agent_model have no ux_design_model line and zero warnings.
    fs.writeFileSync(f, 'agent_model: neon\n');
    expect(readPreferencesFile(f, 'ux_design_model')).toEqual({ value: null, warnings: [] });

    // Duplicate ux_design_model errors for ux_design, never for agent_model.
    fs.writeFileSync(f, 'agent_model: neon\nux_design_model: fable\nux_design_model: opus\n');
    expect(readPreferencesFile(f)).toEqual({ value: 'neon', warnings: [] });
    expect(() => readPreferencesFile(f, 'ux_design_model')).toThrow(/sets ux_design_model twice/);
  });

  test('precedence and graceful fallback: --request > config ux_design_model > preferences ux_design_model > agent_model > host', () => {
    const base = tmp();
    const prefs = path.join(base, 'skill', 'preferences.yaml');
    const e = env(base, { GSTACK_PREFERENCES_FILE: prefs });

    // 1. Neither set -> host default.
    expect(resolveUxDesignModel({ env: e })).toMatchObject({
      role: 'ux_design',
      status: 'host',
      id: null,
      fallbackToAgent: true,
      source: { kind: 'default', path: null, agentSource: 'default' },
      crossFamilyReview: { excludedFamily: null, recommended: [], primary: null },
    });

    // 2. Only agent_model in preferences.yaml -> graceful fallback to agent_model.
    fs.mkdirSync(path.dirname(prefs), { recursive: true });
    fs.writeFileSync(prefs, 'agent_model: neon\n');
    const fromAgentPrefs = resolveUxDesignModel({ env: e });
    expect(fromAgentPrefs).toMatchObject({
      role: 'ux_design',
      status: 'selected',
      provider: 'google',
      model: 'gemini-4-neon',
      id: 'google/gemini-4-neon',
      family: 'neon',
      fallbackToAgent: true,
      source: { kind: 'agent_fallback', path: prefs, agentSource: 'preferences' },
      sources: { config: null, preferences: null, agentFallback: 'neon' },
      warnings: [],
    });

    // 3. ux_design_model in preferences.yaml overrides agent_model fallback.
    fs.writeFileSync(prefs, 'agent_model: neon\nux_design_model: fable\n');
    const fromPrefs = resolveUxDesignModel({ env: e });
    expect(fromPrefs).toMatchObject({
      role: 'ux_design',
      status: 'selected',
      provider: 'anthropic',
      model: 'claude-fable-5-2',
      id: 'anthropic/claude-fable-5-2',
      family: 'fable',
      fallbackToAgent: false,
      source: { kind: 'preferences', path: prefs },
      warnings: [],
    });
    // agent role still resolves to agent_model with zero warnings.
    expect(resolveAgentModel({ env: e })).toMatchObject({ id: 'google/gemini-4-neon', warnings: [] });

    // 4. config.yaml ux_design_model wins over preferences.yaml.
    setConfig(e, 'ux_design_model: openai/gpt-6.2-astra\n');
    expect(resolveUxDesignModel({ env: e })).toMatchObject({
      id: 'openai/gpt-6.2-astra',
      provider: 'openai',
      fallbackToAgent: false,
      source: { kind: 'config' },
      sources: { config: 'openai/gpt-6.2-astra', preferences: 'fable' },
    });

    // 5. Explicit ux_design_model: host stays host rather than falling back to agent_model.
    setConfig(e, 'ux_design_model: host\n');
    expect(resolveUxDesignModel({ env: e })).toMatchObject({
      status: 'host',
      id: null,
      fallbackToAgent: false,
      source: { kind: 'config' },
    });

    // 6. One-job --request wins over everything and is never saved.
    expect(resolveUxDesignModel({ env: e, request: 'fable' })).toMatchObject({
      id: 'anthropic/claude-fable-5-2',
      fallbackToAgent: false,
      source: { kind: 'request', path: null },
    });
  });

  test('CLI --role ux_design and --role design alias resolve identically and enforce usage/error isolation', () => {
    const base = tmp();
    const prefs = path.join(base, 'preferences.yaml');
    fs.writeFileSync(prefs, 'agent_model: neon\nux_design_model: fable\n');
    const e = env(base, { GSTACK_PREFERENCES_FILE: prefs });

    const rUx = modelsMain(['resolve', '--role', 'ux_design', '--json'], e);
    const rDesign = modelsMain(['resolve', '--role', 'design', '--json'], e);
    expect(rUx.code, rUx.stderr).toBe(0);
    expect(rDesign.code, rDesign.stderr).toBe(0);
    const docUx = JSON.parse(rUx.stdout);
    const docDesign = JSON.parse(rDesign.stdout);
    expect(docDesign).toEqual(docUx);
    expect(docUx.ux_design).toMatchObject({
      role: 'ux_design',
      id: 'anthropic/claude-fable-5-2',
      provider: 'anthropic',
      family: 'fable',
      fallbackToAgent: false,
      crossFamilyReview: {
        excludedFamily: 'anthropic',
        allowedFamilies: ['openai', 'google'],
        primary: 'openai/gpt-6.3-astra',
        recommended: ['openai/gpt-6.3-astra', 'google/gemini-4-neon'],
      },
    });

    const human = modelsMain(['resolve', '--role', 'design'], e);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain('ux_design: anthropic/claude-fable-5-2 (fable)');
    expect(human.stdout).toContain('cross-family reviewers: openai/gpt-6.3-astra, google/gemini-4-neon (allowed families: openai, google; excludes: anthropic)');

    // --provider is rejected for both ux_design and design.
    expect(modelsMain(['resolve', '--role', 'ux_design', '--provider', 'anthropic'], e).code).toBe(2);
    expect(modelsMain(['resolve', '--role', 'design', '--provider', 'openai'], e).code).toBe(2);

    // --request works and does not persist to config.yaml.
    const req = modelsMain(['resolve', '--role', 'design', '--request', 'astra'], e);
    expect(req.code, req.stderr).toBe(0);
    expect(req.stdout).toContain('ux_design: openai/gpt-6.3-astra (astra) - requested for this job, not saved');
    expect(fs.existsSync(path.join(e.GSTACK_STATE_ROOT, 'config.yaml'))).toBe(false);

    // Bad ux_design_model (or audit-only carbon) fails only ux_design, never other roles or list.
    setConfig(e, 'ux_design_model: carbon\n');
    const badCarbon = modelsMain(['resolve', '--role', 'ux_design', '--json'], e);
    expect(badCarbon.code).toBe(1);
    const badDoc = JSON.parse(badCarbon.stdout);
    expect(badDoc).toMatchObject({ ok: false, ux_design: null });
    expect(badDoc.errors[0]).toMatchObject({ reason: 'invalid_ux_design_model', key: 'ux_design_model' });
    expect(badDoc.errors[0].problem).toContain('restricted to read-only audits');

    expect(modelsMain(['resolve', '--role', 'agent'], e).code).toBe(0);
    expect(modelsMain(['resolve', '--role', 'plan-review', '--provider', 'openai'], e, 'linux', base).code).toBe(0);
    const listJson = JSON.parse(modelsMain(['list', '--json'], e, 'linux', base).stdout);
    expect(listJson.ok).toBe(true);
    expect(listJson.agent).toMatchObject({ id: 'google/gemini-4-neon' });
    expect(listJson.ux_design.error.reason).toBe('invalid_ux_design_model');

    // Control characters in preferences.yaml are sanitized when rendered.
    setConfig(e, 'ux_design_model: fable\n');
    fs.writeFileSync(prefs, 'ux_design_model: x\u001b]0;title\u0007\u009b31m\u202e\n');
    const rendered = renderUxDesignModel(resolveUxDesignModel({ env: e })).join('\n');
    expect(rendered).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/);
  });

  test('cross-family reviewer selection excludes author family for Anthropic, Google, and OpenAI', () => {
    // Anthropic author (e.g. Fable 5.2 / Opus 5.5) -> non-Anthropic reviewers only (OpenAI or Google).
    const anthropicReview = selectCrossFamilyReviewers('anthropic', 'claude-fable-5-2');
    expect(anthropicReview.excludedFamily).toBe('anthropic');
    expect(anthropicReview.allowedFamilies).toEqual(['openai', 'google']);
    expect(anthropicReview.allowedFamilies).not.toContain('anthropic');
    expect(anthropicReview.recommended).toEqual(['openai/gpt-6.3-astra', 'google/gemini-4-neon']);
    expect(anthropicReview.primary).toBe('openai/gpt-6.3-astra');
    expect(isCrossFamilyReviewer('anthropic/claude-fable-5-2', 'anthropic/claude-opus-5-5')).toBe(false);
    expect(isCrossFamilyReviewer('anthropic/claude-fable-5-2', 'anthropic/claude-fable-5-2')).toBe(false);
    expect(isCrossFamilyReviewer('anthropic/claude-fable-5-2', 'openai/gpt-6.2-astra')).toBe(true);
    expect(isCrossFamilyReviewer('anthropic/claude-fable-5-2', 'google/gemini-4-neon')).toBe(true);

    // Google author (e.g. Gemini 4 Neon) -> non-Google reviewers only (Anthropic or OpenAI).
    const googleReview = selectCrossFamilyReviewers('google', 'gemini-4-neon');
    expect(googleReview.excludedFamily).toBe('google');
    expect(googleReview.allowedFamilies).toEqual(['anthropic', 'openai']);
    expect(googleReview.allowedFamilies).not.toContain('google');
    expect(googleReview.recommended).toEqual(['anthropic/claude-opus-5-6', 'openai/gpt-6.3-astra']);
    expect(googleReview.primary).toBe('anthropic/claude-opus-5-6');
    expect(isCrossFamilyReviewer('google/gemini-4-neon', 'google/gemini-4-carbon')).toBe(false);
    expect(isCrossFamilyReviewer('google/gemini-4-neon', 'google/gemini-4-neon')).toBe(false);
    expect(isCrossFamilyReviewer('google/gemini-4-neon', 'anthropic/claude-opus-5-5')).toBe(true);
    expect(isCrossFamilyReviewer('google/gemini-4-neon', 'openai/gpt-6.2-astra')).toBe(true);

    // OpenAI author (e.g. GPT-6.2 Astra / Sol) -> non-OpenAI reviewers only (Anthropic or Google).
    const openaiReview = selectCrossFamilyReviewers('openai', 'gpt-6.2-astra');
    expect(openaiReview.excludedFamily).toBe('openai');
    expect(openaiReview.allowedFamilies).toEqual(['anthropic', 'google']);
    expect(openaiReview.allowedFamilies).not.toContain('openai');
    expect(openaiReview.recommended).toEqual(['anthropic/claude-opus-5-6', 'google/gemini-4-neon']);
    expect(openaiReview.primary).toBe('anthropic/claude-opus-5-6');
    expect(isCrossFamilyReviewer('openai/gpt-6.2-astra', 'openai/gpt-6.2-sol')).toBe(false);
    expect(isCrossFamilyReviewer('openai/gpt-6.2-astra', 'anthropic/claude-opus-5-5')).toBe(true);
    expect(isCrossFamilyReviewer('openai/gpt-6.2-astra', 'google/gemini-4-neon')).toBe(true);

    // Cloud-hosted cross-lab ids (e.g. Claude on Google) resolve by model family, never recommending same-family review.
    expect(authorProviderFamily('google', 'claude-fable-5-2')).toBe('anthropic');
    expect(selectCrossFamilyReviewers('google', 'claude-fable-5-2')).toMatchObject({
      excludedFamily: 'anthropic',
      allowedFamilies: ['openai', 'google'],
      primary: 'openai/gpt-6.3-astra',
    });
    expect(isCrossFamilyReviewer('google/claude-fable-5-2', 'anthropic/claude-opus-5-5')).toBe(false);

    // Proxy-routed Anthropic / Google / OpenAI ids (including hyphenated router slugs) resolve to their true family.
    expect(authorProviderFamily('bedrock', 'us.anthropic.claude-fable-5-2')).toBe('anthropic');
    expect(authorProviderFamily('openrouter', 'anthropic-claude')).toBe('anthropic');
    expect(authorProviderFamily('gemini', 'gemini-4-neon')).toBe('google');
    expect(authorProviderFamily('azure', 'gpt-6.2-astra')).toBe('openai');
    expect(selectCrossFamilyReviewers('bedrock', 'us.anthropic.claude-fable-5-2').allowedFamilies).toEqual(['openai', 'google']);
    expect(selectCrossFamilyReviewers('openrouter', 'anthropic-claude').allowedFamilies).toEqual(['openai', 'google']);

    // Routed audit-only carbon IDs are rejected by parseAgentModel too.
    expect(parseAgentModel('openrouter/google-gemini-4-carbon')).toBeNull();
    expect(parseAgentModel('openrouter/gemini-4-carbon-preview')).toBeNull();

    // Opaque router, prototype keys (constructor), and hyphenated non-OpenAI o1/codex names stay unrecognized (fail closed).
    expect(authorProviderFamily('openrouter', 'custom-opaque-model')).toBeNull();
    expect(authorProviderFamily('constructor', 'custom-model')).toBeNull();
    expect(authorProviderFamily('groq', 'llama-4-o1')).toBeNull();
    expect(authorProviderFamily('together', 'deepseek-v4-codex-lite')).toBeNull();
    expect(selectCrossFamilyReviewers('openrouter', 'custom-opaque-model')).toEqual({
      excludedFamily: null,
      allowedFamilies: ['anthropic', 'openai', 'google'],
      recommended: [],
      primary: null,
    });
    expect(selectCrossFamilyReviewers('constructor', 'custom-model').excludedFamily).toBeNull();
    expect(isCrossFamilyReviewer('openrouter/custom-opaque-model', 'anthropic/claude-opus-5-5')).toBe(false);
    const opaqueSelection = resolveUxDesignModel({ env: env(tmp()), request: 'openrouter/custom-opaque-model' });
    expect(renderUxDesignModel(opaqueSelection).join('\n')).toContain('is unrecognized');

    // Recognized third-party labs (including OpenRouter hyphenated slugs) allow all three frontier families; host stays fail-closed.
    expect(authorProviderFamily('x-ai', 'grok-4')).toBe('xai');
    expect(authorProviderFamily('z-ai', 'glm-5')).toBe('zai');
    expect(selectCrossFamilyReviewers('xai', 'grok-4.7').allowedFamilies).toEqual(['anthropic', 'openai', 'google']);
    expect(isCrossFamilyReviewer(null, 'openai/gpt-6.2-astra')).toBe(false);
    expect(isCrossFamilyReviewer('host', 'openai/gpt-6.2-astra')).toBe(false);

    // Fallback error from invalid agent_model names the fallback context clearly.
    const badFallbackEnv = env(tmp());
    setConfig(badFallbackEnv, 'agent_model: not-a-model\n');
    expect(() => resolveUxDesignModel({ env: badFallbackEnv })).toThrow(/while falling back from unset ux_design_model to agent_model/);
  });

  test('gstack-models help, resolve output, docs/model-policy.md, and factory.md enforce the strict UI-only vs backend model split', () => {
    const base = tmp();
    const prefs = path.join(base, 'preferences.yaml');
    fs.writeFileSync(prefs, 'agent_model: neon\nux_design_model: fable\n');
    const e = env(base, { GSTACK_PREFERENCES_FILE: prefs });

    const help = modelsMain(['--help'], e);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('strictly for UX, UI, and');
    expect(help.stdout).toContain('stream proxies, VPNs');
    expect(help.stdout).toContain('push notifications, tests, and plumbing');
    expect(help.stdout).toContain('MUST stay on agent_model');

    const resolvedHuman = modelsMain(['resolve', '--role', 'ux_design'], e);
    expect(resolvedHuman.code).toBe(0);
    expect(resolvedHuman.stdout).toContain('scope: strictly UX, UI, and design views/components (plus bounded hard/security escalation legs)');
    expect(resolvedHuman.stdout).toContain('backend, infrastructure, OAuth, stream proxies, VPNs, computer vision/data pipelines, push notifications, tests, and plumbing on agent_model');

    const resolvedJson = JSON.parse(modelsMain(['resolve', '--role', 'design', '--json'], e).stdout);
    expect(resolvedJson.ux_design.scope).toEqual({
      strictlyFor: 'UX, UI, and design views/components (plus bounded hard/security escalation legs)',
      keepOnAgentModel: 'backend, infrastructure, OAuth, stream proxies, VPNs, computer vision/data pipelines, push notifications, tests, and plumbing',
    });

    const policyDoc = fs.readFileSync(path.join(REPO, 'docs', 'model-policy.md'), 'utf8');
    expect(policyDoc).toContain('Strict UI-only vs backend model split.');
    expect(policyDoc).toContain('strictly for UX, UI, and design');
    expect(policyDoc).toContain('stream proxies, VPNs, computer vision and data pipelines');
    expect(policyDoc).toContain('push notifications, test suites, and general plumbing');

    // factory.md delegates detailed UI-only vs backend model split prose to docs/model-policy.md
    // and visual-gate rules to docs/first-use-check.md instead of duplicating them inline.
    const factoryDoc = fs.readFileSync(path.join(REPO, 'capy', 'skill', 'gstack', 'factory.md'), 'utf8');
    expect(factoryDoc).toContain('--role ux_design');
    expect(factoryDoc).toContain('docs/model-policy.md');
    expect(factoryDoc).toContain('gstack-first-use visual-gate');
    expect(factoryDoc).toContain('docs/first-use-check.md');
  });
});
