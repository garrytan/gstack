import { describe, expect, spyOn, test } from 'bun:test';
import Anthropic from '@anthropic-ai/sdk';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ARM_JUDGE_MODEL, callJudge, JudgeRefusalError, type CallJudgeOptions, type JudgeResponseMeta } from './helpers/llm-judge';
import {
  analyze, assertSavedRun, classifyError, loadCalibrationConfigs, loadCorpus, undispatched, PANEL_SAMPLES, PHASES, planCalls, priceManifest, requestHash, runCalls, runSample, savedRunModel,
  type CalibrationConfig, type CorpusItem, type JudgeCall, type SampleRecord,
} from '../scripts/judge-calibration';

const item = (id: string, expected: 'pass' | 'fail', split: 'dev' | 'heldout' = 'dev'): CorpusItem =>
  ({ id, category: expected, expected, split, rationale: 'fixture', inputs: { text: `doc ${id}` } });

const config: CalibrationConfig = {
  id: 'stub', priority: 1, cases: ['a', 'b'], model: 'claude-fable-5-1',
  build: inputs => `grade: ${inputs.text}`,
  oldOptions: {},
  newOptions: { jsonSchema: { type: 'object' } },
  validate: value => { if (typeof (value as { score?: unknown })?.score !== 'number') throw new Error('score missing'); },
  verdict: samples => samples.filter(sample => (sample as { score: number }).score >= 4).length * 2 > samples.length ? 'pass' : 'fail',
  estimatedOutputTokens: 1000,
};

/** Stub provider keyed by prompt and phase; usage is reported through the real onResponse seam. */
function stub(score: (prompt: string, opts: CallJudgeOptions, n: number) => unknown): { call: JudgeCall; calls: Array<{ prompt: string; opts: CallJudgeOptions }> } {
  const calls: Array<{ prompt: string; opts: CallJudgeOptions }> = [];
  return {
    calls,
    call: async (prompt, _model, opts) => {
      calls.push({ prompt, opts });
      opts.onResponse?.({ id: 'msg', model: 'claude-fable-5-1', stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 1000 } });
      const value = score(prompt, opts, calls.length);
      if (value instanceof Error) throw value;
      return value;
    },
  };
}

const records = async (items: CorpusItem[], call: JudgeCall) => {
  const out: SampleRecord[] = [];
  for (const split of ['dev', 'heldout'] as const) out.push(...(await runCalls(config, planCalls(items, split), { budgetUsd: 1000, call })).records);
  return out;
};

describe('judge calibration harness (free, stubbed provider)', () => {
  test('every item gets two independent old panels and one new panel, each sample a direct call', async () => {
    const items = [item('p1', 'pass'), item('f1', 'fail'), item('h1', 'pass', 'heldout')];
    const provider = stub(() => ({ score: 5 }));
    const out = await records(items, provider.call);
    expect(provider.calls).toHaveLength(items.length * PHASES.length * PANEL_SAMPLES);
    for (const entry of items) {
      for (const phase of PHASES) expect(out.filter(record => record.item === entry.id && record.phase === phase)).toHaveLength(PANEL_SAMPLES);
    }
    expect(provider.calls.filter(call => call.opts.jsonSchema)).toHaveLength(items.length * PANEL_SAMPLES);
    expect(new Set(provider.calls.map(call => call.prompt))).toEqual(new Set(items.map(entry => `grade: ${entry.inputs.text}`)));
    // Held-out samples are dispatched only after every development sample.
    const firstHeldout = out.findIndex(record => record.split === 'heldout');
    expect(out.slice(firstHeldout).every(record => record.split === 'heldout')).toBe(true);
  });

  test('the harness never routes through judgePanel or the workflow passing-panel cache', () => {
    const scripts = path.join(import.meta.dir, '..', 'scripts');
    for (const file of ['judge-calibration.ts', 'judge-calibration-configs.ts'].filter(name => fs.existsSync(path.join(scripts, name)))) {
      const source = fs.readFileSync(path.join(scripts, file), 'utf8');
      const imports = source.match(/^import[\s\S]*?from '[^']+';$/gm) ?? [];
      expect(imports.length).toBeGreaterThan(0);
      expect(imports.join('\n')).not.toMatch(/\bjudgePanel\b|workflow-judge-cache|eval-input-cache/);
      expect(source.replace(/^\s*(?:\/\*\*|\*|\/\/).*$/gm, '')).not.toMatch(/\bjudgePanel\(|prepareWorkflowJudgeCache|lookupEvalInputCache/);
    }
  });

  test('a second old panel is sampled, not replayed: old-vs-old flips are counted', async () => {
    const items = [item('p1', 'pass')];
    const provider = stub((_prompt, opts, n) => ({ score: opts.jsonSchema ? 5 : n <= 3 ? 5 : 2 }));
    // Force the old panels apart: the first three old calls pass, the next three fail.
    let oldCalls = 0;
    const call: JudgeCall = (prompt, model, opts) => provider.call(prompt, model, opts).then(value =>
      opts.jsonSchema ? value : ({ score: ++oldCalls <= 3 ? 5 : 2 }));
    const result = analyze(config, items, await records(items, call));
    expect(result.all.old_flips).toEqual({ flips: 1, compared: 1 });
  });

  test('error kinds are recorded per sample and never count as verdicts', async () => {
    expect(classifyError(new JudgeRefusalError({ content: [] }))).toBe('refusal');
    expect(classifyError(new Error('Judge response truncated at max_tokens=8192 (model=m)'))).toBe('truncation');
    expect(classifyError(new SyntaxError('Unexpected token'))).toBe('parse');
    expect(classifyError(new Error('Judge returned non-JSON: hi'))).toBe('parse');
    expect(classifyError(new Error('Structured judge did not complete: stop_reason=pause_turn'))).toBe('parse');
    expect(classifyError(Object.assign(new Error('Overloaded'), { status: 529 }))).toBe('transport');

    const planned = { item: item('p1', 'pass'), phase: 'new' as const, sample: 0 };
    const schema = await runSample(config, planned, stub(() => ({ verdict: 'yes' })).call);
    expect(schema).toMatchObject({ status: 'error', error_kind: 'schema', cost_usd: 0.06 });
    expect(schema).not.toHaveProperty('value');
    const refusal = await runSample(config, planned, stub(() => new JudgeRefusalError({ content: [] })).call);
    expect(refusal).toMatchObject({ status: 'error', error_kind: 'refusal' });

    // One errored new sample leaves that panel incomplete: excluded from flips, counted as an error.
    const items = [item('p1', 'pass'), item('p2', 'pass')];
    let newCalls = 0;
    const result = analyze(config, items, await records(items, stub((_prompt, opts) =>
      opts.jsonSchema && ++newCalls === 1 ? new SyntaxError('bad json') : { score: 5 }).call));
    expect(result.errors.new).toMatchObject({ parse: 1, samples: 6 });
    expect(result.errors.old).toMatchObject({ parse: 0, samples: 12, rate: 0 });
    expect(result.all.new_flips.compared).toBe(1);
    expect(result.all.old_flips.compared).toBe(2);
    expect(result.prose_step_triggered.triggered).toBe(true);
    expect(result.prose_step_triggered.reasons).toContain('new prompt has errored samples');
  });

  test('latency is measured per sample and the p95 gate holds the schema back', async () => {
    let now = 0;
    const clock = () => now;
    const slow: JudgeCall = async (_prompt, _model, opts) => { now += opts.jsonSchema ? 100_000 : 10_000; return { score: 5 }; };
    const items = [item('p1', 'pass')];
    const out: SampleRecord[] = (await runCalls(config, planCalls(items, 'dev'), { budgetUsd: 1000, call: slow, clock, concurrency: 1 })).records;
    expect(out.filter(record => record.phase === 'new').every(record => record.latency_ms === 100_000)).toBe(true);
    const result = analyze(config, items, out);
    expect(result.latency_p95_ms).toEqual({ old: 10_000, new: 100_000 });
    expect(result.landing.lands).toBe(false);
    expect(result.landing.reasons.join(' ')).toContain('p95 latency');
  });

  test('landing: flips at most old+1, agreement does not drop, zero new false passes', async () => {
    const items = [item('p1', 'pass'), item('f1', 'fail'), item('f2', 'fail')];
    const same = analyze(config, items, await records(items, stub(prompt => ({ score: prompt.includes('p1') ? 5 : 1 })).call));
    expect(same.landing).toEqual({ lands: true, reasons: [], strict_no_flip_increase: true });
    expect(same.all.agreement).toEqual({ 'old-a': 3, 'old-b': 3, new: 3 });

    const leaky = analyze(config, items, await records(items, stub((prompt, opts) =>
      ({ score: prompt.includes('p1') || (opts.jsonSchema && prompt.includes('f1')) ? 5 : 1 })).call));
    expect(leaky.all.new_false_passes).toEqual(['f1']);
    expect(leaky.landing.lands).toBe(false);
    expect(leaky.landing.reasons.join(' ')).toContain('new false passes: f1');
    expect(leaky.landing.reasons.join(' ')).toContain('agreement dropped');
  });

  test('two consecutive transport failures stop the study; the budget stops dispatch before it is passed', async () => {
    const items = [item('p1', 'pass'), item('p2', 'pass')];
    const down = await runCalls(config, planCalls(items, 'dev'), { budgetUsd: 1000, concurrency: 1,
      call: stub(() => Object.assign(new Error('socket hang up'), { status: 500 })).call });
    expect(down.records).toHaveLength(2);
    expect(down.stopped).toContain('infrastructure');

    const capped = await runCalls(config, planCalls(items, 'dev'), { budgetUsd: 0.5, concurrency: 1, call: stub(() => ({ score: 5 })).call });
    expect(capped.stopped).toContain('budget');
    expect(capped.records.reduce((sum, record) => sum + record.cost_usd, 0)).toBeLessThanOrEqual(0.5);
    const result = analyze(config, items, capped.records, capped.stopped);
    expect(result.complete).toBe(false);
    expect(result.landing.lands).toBe(false);
  });

  test('resume completes only never-dispatched planned calls and never redraws a recorded sample', async () => {
    const items = [item('p1', 'pass'), item('p2', 'pass')];
    const planned = planCalls(items, 'dev');
    const first = await runCalls(config, planned.slice(0, 7), { budgetUsd: 1000, call: stub(() => ({ score: 5 })).call });
    const rest = undispatched(planned, first.records);
    expect(rest).toEqual(planned.slice(7));
    const provider = stub(() => ({ score: 5 }));
    const second = await runCalls(config, rest, { budgetUsd: 1000, call: provider.call });
    expect(provider.calls).toHaveLength(planned.length - 7);
    expect(undispatched(planned, [...first.records, ...second.records])).toEqual([]);
    expect(analyze(config, items, [...first.records, ...second.records]).complete).toBe(true);
  });

  test('calibration covers the full request before dispatch and keeps unreported charges reserved', async () => {
    const live = (await loadCalibrationConfigs()).all.find(c => c.corpus === 'arm')!;
    const planned = planCalls(loadCorpus(live.corpus!), 'dev').slice(0, 3);
    let attempts = 0;
    const call: JudgeCall = async (_prompt, model, opts) => {
      attempts++;
      opts.onResponse?.({ model, id: null, stop_reason: 'STOP', usage: { input_tokens: 2000, output_tokens: 500 } });
      return { over_engineering: 0, construct: 'none', reasoning: 'minimal' };
    };
    const tiny = await runCalls(live, planned, { budgetUsd: 0.01, call });
    expect(attempts).toBe(0);
    expect(tiny.stopped).toContain('budget');
    const missing = await runCalls(live, planned, { budgetUsd: 0.24, call: async () => { throw new Error('timeout'); } });
    expect(missing.records).toHaveLength(1);
    expect(missing.records[0]?.usage).toBeNull();
    expect(missing.records[0]?.cost_usd).toBeGreaterThan(0.12);
    expect(missing.stopped).toContain('budget');
    const metered = await runCalls(live, planned, { budgetUsd: 0.24, call });
    expect(metered.records).toHaveLength(3);
    expect(metered.stopped).toBeNull();
  });

  test('a saved run belongs to the one judge that made it: another judge or changed options never resume or re-label it', async () => {
    const out = await records([item('p1', 'pass')], stub(() => ({ score: 5 })).call);
    expect(new Set(out.map(record => record.model))).toEqual(new Set([config.model]));
    const saved = { model: config.model, request_hash: { old: requestHash(config, 'old-a'), new: requestHash(config, 'new') } };
    const unnamed = out.map(({ model: _model, ...record }) => record);
    for (const [samples, result] of [[out, null], [out, saved], [unnamed, saved]] as const) expect(() => assertSavedRun(config, [...samples], result)).not.toThrow();
    const newer = { ...config, model: 'claude-fable-5-2' };
    for (const [samples, result] of [[out, null], [unnamed, saved]] as const) expect(() => assertSavedRun(newer, [...samples], result)).toThrow(/a new judge needs a new config id/);
    expect(() => assertSavedRun({ ...config, id: 'other' }, out, saved)).toThrow(/samples of another config/);
    expect(() => assertSavedRun({ ...config, newOptions: { ...config.newOptions, effort: 'low' } }, out, saved)).toThrow(/request options changed/);
    expect(() => savedRunModel(unnamed, null)).toThrow(/named: none/);
    expect(() => savedRunModel([out[0]!, ...unnamed], null)).toThrow(/does not name one judge/);
    expect(() => savedRunModel([...out, { ...out[0]!, model: newer.model }], saved)).toThrow(/claude-fable-5-1, claude-fable-5-2/);
  });

  test('callJudge reports usage and stop reason through onResponse without sending it', async () => {
    const key = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'test-only-key';
    const create = spyOn(Anthropic.Messages.prototype, 'create').mockResolvedValue({ id: 'msg_1', model: 'claude-fable-5-1',
      stop_reason: 'end_turn', content: [{ type: 'text', text: '{"score":4}' }], usage: { input_tokens: 12, output_tokens: 34 } } as never);
    try {
      const seen: JudgeResponseMeta[] = [];
      expect(await callJudge<{ score: number }>('grade', 'claude-fable-5-1', { onResponse: meta => seen.push(meta) })).toEqual({ score: 4 });
      expect(seen).toEqual([{ id: 'msg_1', model: 'claude-fable-5-1', stop_reason: 'end_turn', usage: { input_tokens: 12, output_tokens: 34 } }]);
      expect(create.mock.calls[0]![0]).toEqual({ model: 'claude-fable-5-1', max_tokens: 8192, messages: [{ role: 'user', content: 'grade' }] });
    } finally {
      create.mockRestore();
      if (key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = key;
    }
  });

  test('the manifest prices every call in priority order from a committed corpus', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-cal-'));
    try {
      for (const id of ['second', 'first']) {
        fs.mkdirSync(path.join(root, id, 'inputs'), { recursive: true });
        fs.writeFileSync(path.join(root, id, 'inputs', 'p1.text.md'), 'from file');
        fs.writeFileSync(path.join(root, id, 'corpus.json'), JSON.stringify({ items: [
          { ...item('p1', 'pass'), inputs: { text: { file: 'inputs/p1.text.md' } } }, item('f1', 'fail', 'heldout')] }));
      }
      expect(loadCorpus('first', root)[0]!.inputs.text).toBe('from file');
      const entries = await priceManifest([{ ...config, id: 'second', priority: 2 }, { ...config, id: 'first', priority: 1 }, { ...config, id: 'absent', priority: 0 }],
        async () => 2000, root);
      expect(entries.map(entry => entry.config)).toEqual(['first', 'second']);
      expect(entries[0]).toMatchObject({ items: 2, calls: 18, input_tokens: 36_000, estimated_cost_usd: 1.26 });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('committed calibration configurations and corpora', () => {
  test('comparison (1) changes only the JSON schema; prompts come from the eval builders', async () => {
    const { CALIBRATION_CONFIGS } = await import('../crew/scripts/judge-calibration-configs');
    expect(CALIBRATION_CONFIGS.map(config => config.id)).toEqual(['arm', `arm-${ARM_JUDGE_MODEL}`]);
    expect(CALIBRATION_CONFIGS.map(config => config.priority)).toEqual([1, 2]);
    for (const config of CALIBRATION_CONFIGS) {
      const { jsonSchema, ...rest } = config.newOptions;
      expect(jsonSchema).toBeTruthy();
      expect(rest).toEqual(config.oldOptions);
      expect(config.oldOptions).not.toHaveProperty('jsonSchema');
    }
  });

  test('every corpus is 24 preregistered, second-reviewed items with a stratified held-out third', async () => {
    const { CALIBRATION_CONFIGS } = await import('../crew/scripts/judge-calibration-configs');
    for (const config of CALIBRATION_CONFIGS) {
      const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dir, 'fixtures', 'judge-calibration', config.corpus ?? config.id, 'corpus.json'), 'utf8'));
      const items = loadCorpus(config.corpus ?? config.id);
      expect(items).toHaveLength(24);
      for (const category of ['pass', 'fail', 'adjacent'] as const) expect(items.filter(entry => entry.category === category)).toHaveLength(8);
      expect(items.filter(entry => entry.split === 'heldout').map(entry => entry.id).sort()).toEqual(['a07', 'a08', 'f06', 'f07', 'f08', 'p06', 'p07', 'p08']);
      for (const entry of raw.items) {
        expect(['pass', 'fail']).toContain(entry.expected);
        if (entry.category !== 'adjacent') expect(entry.expected).toBe(entry.category);
        expect(['pass', 'fail']).toContain(entry.second_review?.verdict);
        if (entry.second_review.verdict !== (entry.author_expected ?? entry.expected)) expect(entry.adjudication).toBeTruthy();
      }
      for (const entry of items) {
        const prompt = config.build(entry.inputs);
        for (const value of Object.values(entry.inputs)) expect(prompt).toContain(value.trim().slice(0, 200));
      }
    }
  });

  test('historical configs refuse pricing, run and resume before any provider call; each has a live successor on the newest judge and the same corpus', async () => {
    const { all } = await loadCalibrationConfigs();
    expect(all.map(c => [c.id, c.historical, c.model])).toEqual([
      ['arm', true, 'claude-fable-5-1'], [`arm-${ARM_JUDGE_MODEL}`, false, ARM_JUDGE_MODEL],
      ['arm-pair', true, 'claude-fable-5-1'], [`arm-pair-${ARM_JUDGE_MODEL}`, false, ARM_JUDGE_MODEL],
    ]);
    const reached = async () => { throw new Error('a provider was reached'); };
    for (const old of all.filter(c => c.historical)) {
      const live = all.find(c => c.corpus === old.id)!;
      expect(live.historical).toBe(false);
      const calls = planCalls(loadCorpus(old.id), 'dev');
      const refused = /never priced, run or resumed/;
      await expect(runCalls(old, calls, { budgetUsd: 100, call: reached })).rejects.toThrow(refused);
      await expect(runSample(old, calls[0]!, reached)).rejects.toThrow(refused);
      await expect(priceManifest([live, old], reached)).rejects.toThrow(refused);
      expect(() => assertSavedRun(live, [{ config: live.id, model: old.model } as SampleRecord], null)).toThrow(/a new judge needs a new config id/);

      const asked: string[] = [];
      const [entry] = await priceManifest([live], async model => { asked.push(model); return 10; });
      expect(entry).toMatchObject({ config: live.id, model: ARM_JUDGE_MODEL, items: loadCorpus(old.id).length });
      expect(new Set(asked)).toEqual(new Set([ARM_JUDGE_MODEL]));
      const sampled: string[] = [];
      const { records: [record] } = await runCalls(live, calls.slice(0, 1), { budgetUsd: 100, call: async (_prompt, model) => { sampled.push(model); return {}; } });
      expect(sampled).toEqual([ARM_JUDGE_MODEL]);
      expect(record).toMatchObject({ config: live.id, model: ARM_JUDGE_MODEL });
    }
  });

  test('the CLI refuses run and resume of a historical config before it reads any saved run', () => {
    const script = path.resolve(import.meta.dir, '..', 'scripts', 'judge-calibration.ts');
    for (const [command, id] of [['run', 'arm'], ['resume', 'arm'], ['run', 'arm-pair'], ['resume', 'arm-pair']] as const) {
      const r = spawnSync(process.execPath, [script, command, '--config', id, '--budget', '1'], { encoding: 'utf8', timeout: 30_000, env: { ...process.env, ANTHROPIC_API_KEY: '' } });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`${id} is the record of a finished claude-fable-5-1 run`);
    }
  });

  test('panel verdicts restate each eval pass rule', async () => {
    const { CALIBRATION_CONFIGS } = await import('../crew/scripts/judge-calibration-configs');
    const byId = Object.fromEntries(CALIBRATION_CONFIGS.map(config => [config.id, config]));
    const arm = (over_engineering: number) => ({ over_engineering, construct: over_engineering ? 'helper' : 'none', reasoning: '' });
    expect(byId.arm!.verdict([arm(0), arm(1), arm(3)])).toBe('pass');
    expect(byId.arm!.verdict([arm(1), arm(2), arm(2)])).toBe('fail');
    expect(() => byId.arm!.validate({ over_engineering: 0, construct: 'helper', reasoning: '' })).toThrow();
  });
});

describe('landed schemas match the recorded calibration', () => {
  const judgeSource = fs.readFileSync(path.join(import.meta.dir, 'helpers', 'llm-judge.ts'), 'utf8');
  const result = (id: string) => JSON.parse(fs.readFileSync(path.join(import.meta.dir, 'fixtures', 'judge-calibration', id, 'runs', 'comparison-1.result.json'), 'utf8'));
  test('armJudge sends ARM_JUDGE_SCHEMA because its calibration landed', () => {
    expect(result('arm').landing.lands).toBe(true);
    expect(judgeSource).toContain('buildArmJudgePrompt(task, diff), ARM_JUDGE_MODEL, { jsonSchema: ARM_JUDGE_SCHEMA })');
  });
});

describe('retired skill-prose judges (GST-1371)', () => {
  // Value: protects=the removal of the skill-prose clarity judges; fails_when=a merge or revert restores their control-bundle script or the cookie manual-review record that scripts/lib/paid-report.ts now rejects; why_new=no remaining test names either path; seam=none; no_claim=that the kept judges pass
  test('the control-bundle script and the cookie manual-review record stay deleted', () => {
    const root = path.resolve(import.meta.dir, '..');
    for (const file of ['scripts/judge-controls.ts', '.github/cookie-workflow-manual-review.json']) {
      expect(fs.existsSync(path.join(root, file)), `${file} was retired with the skill-prose judges (GST-1371); fix: delete it`).toBe(false);
    }
  });
});
