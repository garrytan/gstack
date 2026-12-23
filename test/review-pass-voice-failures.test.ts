/**
 * The Capy pass program when an outside voice hangs, stops or is refused on cyber policy (R95).
 * Split from test/review-pass.test.ts; shared fixtures live in test/helpers/review-pass-harness.ts.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { READ_ONLY_RETRY } from '../lib/review-brief';
import { planCyberRetry, type Manifest } from '../lib/review-pass';
import { ROOT, BIN, repo, cleanReply, host, runPass, bin } from './helpers/review-pass-harness';

describe('Capy pass program (fake host, real bins)', () => {
  // Value: protects=GST-1104 (TRUT-7, truther#1159): an outside voice that runs past the stuck limit, or ends stopped or failed with no result, is stopped and recorded as unavailable coverage under its own runner and model, and Step 11 goes on to judge the native voice; fails_when=the stuck subagent is left running (TRUT-7 p2 burned 16.9M tokens before anyone stopped it), the pass stops with nothing recorded, or the returned record names no host-subagent runner so the review-log row falls back to the template's codex;
  //   why_new=GST-1104; seam=lib/capy-review-pass.js reader poll; no_claim=which outside model Step 11 picks
  test('an outside voice that hangs or stops with no result is stopped and recorded unavailable as the host subagent, and Step 11 goes on (GST-1104)', async () => {
    for (const [pass, o] of [['x30p1', { hang: (t: string) => t.endsWith('outside-voice') }], ['x31p1', { stopped: (t: string) => t.endsWith('outside-voice') }], ['x32p1', { fail: (t: string) => t.endsWith('outside-voice') }]] as const) {
      const { dir, env } = repo();
      const out = path.join(dir, '.state/run/p1');
      const h = host(dir, env, { ...o, epoch: Date.now() });
      const base = { base: 'main', out, pass, planFlags: ['--depth-floor', 'full'] };
      expect(await runPass(h, base)).toContain('NEXT: judge (Phase 4)');
      let res = '';
      for (let i = 0; i < 6; i++) {
        res = await runPass(h, { ...base, stage: 'voices', stuckMs: 60_000 });
        if (!res.includes('NEXT: poll')) break;
      }
      expect(res).not.toContain('STOP:');
      expect(res).toContain('COLLECT_UNAVAILABLE: reader=outside-voice');
      expect(res).toContain('OUTSIDE_RECORD: "outside_provider":"host-subagent","outside_model":"openai/gpt-6.2-sol","outside_status":"unavailable"');
      expect(res).toContain('first write this voice its own adversarial-review row with "source":"host-subagent","status":"unavailable","completed":false,"converged":false and no --finish, then the native row');
      expect(res).toContain('NEXT: judge the voices');
      if ('hang' in o) {
        const token = /REVIEW_LOG_START: adversarial-review token=(\S+)/.exec(res)![1]!;
        const record = /OUTSIDE_RECORD: (\S+)/.exec(res)![1]!;
        const log = (row: string, a: string[] = []) => spawnSync(path.join(BIN, 'gstack-review-log'), [row, ...a], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
        expect(log('{"skill":"adversarial-review","status":"unavailable","source":"host-subagent",' + record + ',"phase":"adversarial","completed":false,"converged":false}').status).toBe(0);
        expect(log('{"skill":"adversarial-review","status":"clean","source":"in-host",' + record + ',"phase":"adversarial","completed":true,"converged":true}', ['--finish', token]).status).toBe(0);
        const rows = spawnSync(path.join(BIN, 'gstack-review-read'), [], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 }).stdout.split('---CONFIG---')[0]!.trim().split('\n').map(l => JSON.parse(l));
        expect(rows.map(r => [r.source, r.outside_provider, r.outside_status, r.converged])).toEqual([['host-subagent', 'host-subagent', 'unavailable', false], ['in-host', 'host-subagent', 'unavailable', true]]);
        expect(rows[1].review_freshness).toMatchObject({ status: 'CURRENT' });
      }
      const ov = [...h.subs].find(([, s]) => s.title === 'ship ' + pass + ' outside-voice')!;
      expect(ov[1].status).not.toBe('working');
      expect(h.stops).toEqual('hang' in o ? [ov[0]] : []);
      const v = bin(dir, env, ['verify', '--ledger', path.join(out, 'review-ledger.jsonl')]);
      expect(v.stdout).toMatch(/^BRIEF outside-voice UNAVAILABLE/m);
      expect(v.stdout).not.toContain('MISMATCH');
      expect(v.stdout).toContain('unavailable=1');
    }
  }, 600_000);

  // Value: protects=GST-1104 review finding: an outside voice that wrote its report and then ended stopped or failed is collected from its summary, never replaced by unavailable coverage; fails_when=the pass records the voice unavailable without reading the summary, silently dropping its findings;
  //   why_new=GST-1104 /ship review (three readers); seam=lib/capy-review-pass.js reader poll; no_claim=what the voice found
  test('an outside voice that ends stopped or failed with a report is collected, not marked unavailable (GST-1104)', async () => {
    for (const [pass, o] of [['x33p1', { stopped: (t: string) => t.endsWith('outside-voice') }], ['x34p1', { fail: (t: string) => t.endsWith('outside-voice') }]] as const) {
      const { dir, env } = repo();
      const out = path.join(dir, '.state/run/p1');
      const h = host(dir, env, { ...o, keepSummary: true, output: (t: string) => (t.endsWith('outside-voice') ? 'REVIEW_VERDICT: blocking=0\n\n1. **A guard fails open** - `src/a.ts:1` accepts any input. Severity: Medium. Blocks: no.\n\nRecommendation: fix the guard because it fails open' : cleanReply(t)), epoch: Date.now() });
      const base = { base: 'main', out, pass, planFlags: ['--depth-floor', 'full'] };
      expect(await runPass(h, base)).toContain('NEXT: judge (Phase 4)');
      let res = '';
      for (let i = 0; i < 6; i++) {
        res = await runPass(h, { ...base, stage: 'voices', stuckMs: 60_000 });
        if (!res.includes('NEXT: poll')) break;
      }
      expect(res).not.toContain('STOP:');
      expect(res).not.toContain('COLLECT_UNAVAILABLE: reader=outside-voice');
      expect(res).toContain('OUTSIDE_RECORD: "outside_provider":"host-subagent","outside_model":"openai/gpt-6.2-sol","outside_status":"completed"');
      expect(res).toContain('NEXT: judge the voices');
    }
  }, 600_000);

  // Value: protects=GST-1104 review finding: an outside voice that ends stopped or failed with a summary that is not a review is recorded unavailable and Step 11 goes on; fails_when=collect's COLLECT_NOT_REVIEWED stops the pass and every rerun stops the same way;
  //   why_new=GST-1104 /ship review round 2; seam=lib/capy-review-pass.js reader collect; no_claim=what the summary says
  test('an outside voice that ends stopped with a non-review summary is recorded unavailable, not a stuck pass (GST-1104)', async () => {
    const { dir, env } = repo();
    const out = path.join(dir, '.state/run/p1');
    const h = host(dir, env, { stopped: (t: string) => t.endsWith('outside-voice'), keepSummary: true, output: (t: string) => (t.endsWith('outside-voice') ? 'Stopped before I could read the diff.' : cleanReply(t)), epoch: Date.now() });
    const base = { base: 'main', out, pass: 'x35p1', planFlags: ['--depth-floor', 'full'] };
    expect(await runPass(h, base)).toContain('NEXT: judge (Phase 4)');
    let res = '';
    for (let i = 0; i < 6; i++) {
      res = await runPass(h, { ...base, stage: 'voices', stuckMs: 60_000 });
      if (!res.includes('NEXT: poll')) break;
    }
    expect(res).not.toContain('STOP:');
    expect(res).toContain('COLLECT_UNAVAILABLE: reader=outside-voice');
    expect(res).toContain('"outside_status":"unavailable"');
    expect(res).toContain('NEXT: judge the voices');
    const v = bin(dir, env, ['verify', '--ledger', path.join(out, 'review-ledger.jsonl')]);
    expect(v.stdout).toMatch(/^BRIEF outside-voice UNAVAILABLE/m);
    expect(v.stdout).not.toContain('MISMATCH');
    expect(v.stdout).not.toContain('NOT_REVIEWED');
  }, 300_000);

  // Bounded cyber_policy retry chain: a cyber_policy refusal of the outside voice is retried once on Claude Opus 5.6 with the read-only brief, then on Gemini 4 Carbon with the original brief (never silently falling back to GPT Astra); when every eligible attempt fails the second-family read is missing, disclosed, and Step 11 goes on.
  const CYBER = fs.readFileSync(path.join(ROOT, 'test/fixtures/cyber-policy/capy-latest-error.txt'), 'utf8').trim();
  const voiceReply = (t: string) => (t.includes('outside-voice') ? 'REVIEW_VERDICT: blocking=0\n\nRecommendation: ship as-is because no finding survived' : cleanReply(t));
  async function refusedVoices(pass: string, error: (title: string) => string | undefined, lane: Record<string, unknown> = {}) {
    const { dir, env } = repo();
    const out = path.join(dir, '.state/run/p1');
    const h = host(dir, env, { error, output: voiceReply, epoch: Date.now() });
    const base = { base: 'main', out, pass, planFlags: ['--depth-floor', 'full'], ...lane };
    expect(await runPass(h, base)).toContain('NEXT: judge (Phase 4)');
    let res = '', all = '';
    for (let i = 0; i < 12; i++) {
      res = await runPass(h, { ...base, stage: 'voices', stuckMs: 60_000 });
      all += res + '\n';
      if (!res.includes('NEXT: poll')) break;
    }
    const created = (suffix: string) => h.creates.find(c => c.title === 'ship ' + pass + ' ' + suffix);
    const verify = bin(dir, env, ['verify', '--ledger', path.join(out, 'review-ledger.jsonl')]).stdout;
    return { res, all, h, created, verify, base };
  }

  test('a cyber_policy refusal on a Gemini lane retries once on Claude Opus 5.6 with the read-only brief and never selects Astra', async () => {
    const lane = { laneModel: 'google/gemini-4-neon', models: { 'outside-voice': { model_id: 'openai/gpt-6.2-sol', reasoning_mode: 'medium' } } };
    const { res, all, h, created, verify } = await refusedVoices('x40p1', t => (t.endsWith(' outside-voice') ? CYBER : undefined), lane);
    expect(res).not.toContain('STOP:');
    expect(all).toContain('RETRY: reader=outside-voice/opus-read-only model=anthropic/claude-opus-5-6 brief=read-only');
    expect(all).toMatch(/COLLECT_UNAVAILABLE: reader=outside-voice .*/);
    const opus = created('outside-voice/opus-read-only')!;
    expect(opus.model).toEqual({ model_id: 'anthropic/claude-opus-5-6', reasoning_mode: 'high' });
    expect(opus.prompt).toContain(READ_ONLY_RETRY);
    expect(opus.prompt).not.toContain('Think like an attacker');
    expect(opus.prompt).not.toContain('Review as a defensive-security and chaos engineer.');
    expect(created('outside-voice')!.prompt).toContain('Review as a defensive-security and chaos engineer.');
    expect(created('outside-voice/gemini-4-carbon')).toBeUndefined();
    expect(h.creates.some(c => JSON.stringify(c.model ?? '').includes('astra'))).toBe(false);
    expect(res).toContain('OUTSIDE_RECORD: "outside_provider":"host-subagent","outside_model":"anthropic/claude-opus-5-6","outside_status":"completed","outside_note":"second-family read by anthropic/claude-opus-5-6 on the read-only retry brief after cyber_policy refused openai/gpt-6.2-sol"');
    expect(res).not.toContain('"outside_model":"openai/gpt-6.2-sol"');
    expect(res).toContain('NEXT: judge the voices');
    expect(verify).toMatch(/^BRIEF outside-voice UNAVAILABLE/m);
    expect(verify).toMatch(/^OUTPUT outside-voice UNAVAILABLE .*reason=".*cyber_policy/m);
    expect(verify).toMatch(/^BRIEF outside-voice\/opus-read-only MATCH/m);
    expect(verify).not.toContain('MISMATCH');
    expect(verify).toMatch(/^VERIFY: .* unavailable=1$/m);
    expect(h.creates.filter(c => c.title.includes('outside-voice')).length).toBe(2);
  }, 600_000);

  test('an Opus retry refusal falls through to Gemini 4 Carbon with the original brief when Google is not taken, then exhausts without Astra', async () => {
    const lane = { laneModel: 'deepseek/deepseek-v4-pro', models: { 'outside-voice': { model_id: 'openai/gpt-6.2-sol', reasoning_mode: 'medium' } } };
    const { res, all, h, created, verify } = await refusedVoices('x41p1', t => (/outside-voice(\/opus-read-only|\/gemini-4-carbon)?$/.test(t) ? CYBER : undefined), lane);
    expect(res).not.toContain('STOP:');
    expect(all).toContain('RETRY: reader=outside-voice/opus-read-only model=anthropic/claude-opus-5-6 brief=read-only');
    expect(all).toContain('RETRY: reader=outside-voice/gemini-4-carbon model=google/gemini-4-carbon brief=original');
    expect(all).toContain('RETRY: exhausted');
    const gemini = created('outside-voice/gemini-4-carbon')!;
    expect(gemini.model).toEqual({ model_id: 'google/gemini-4-carbon', reasoning_mode: 'high' });
    expect(gemini.prompt).toBe(created('outside-voice')!.prompt);
    expect(h.creates.filter(c => c.title.includes('outside-voice')).length).toBe(3);
    expect(h.creates.some(c => JSON.stringify(c.model ?? '').includes('astra'))).toBe(false);
    expect(res).toContain('"outside_model":"google/gemini-4-carbon","outside_status":"unavailable","outside_note":"second-family read missing: cyber_policy refused openai/gpt-6.2-sol, anthropic/claude-opus-5-6 (read-only retry brief) and google/gemini-4-carbon"');
    expect(res).toContain('first write this voice its own adversarial-review row');
    expect(res).toContain('NEXT: judge the voices');
    expect(verify).not.toContain('MISMATCH');
    expect(verify).toMatch(/^BRIEF outside-voice\/gemini-4-carbon UNAVAILABLE/m);
    expect(verify).toMatch(/^VERIFY: .* unavailable=3$/m);
  }, 900_000);

  test('a Google-family lane retries on Opus 5.6, skips Gemini, and records the second-family read missing with no STOP on resume', async () => {
    const lane = { laneModel: 'google/gemini-4-neon', models: { 'outside-voice': { model_id: 'openai/gpt-6.2-sol', reasoning_mode: 'medium' } } };
    const { res, all, h, created, base } = await refusedVoices('x45p1', t => (/outside-voice(\/opus-read-only)?$/.test(t) ? CYBER : undefined), lane);
    expect(all).not.toContain('STOP:');
    expect(all).toContain('RETRY: reader=outside-voice/opus-read-only model=anthropic/claude-opus-5-6 brief=read-only');
    expect(all).toContain('RETRY: exhausted reader=outside-voice/opus-read-only');
    expect(created('outside-voice/gemini-4-carbon')).toBeUndefined();
    expect(h.creates.some(c => JSON.stringify(c.model ?? '').includes('astra'))).toBe(false);
    expect(res).toContain('"outside_status":"unavailable","outside_note":"second-family read missing: cyber_policy refused openai/gpt-6.2-sol and anthropic/claude-opus-5-6 (read-only retry brief)"');
    expect(res).toContain('NEXT: judge the voices');
    const again = await runPass(h, { ...base, stage: 'voices', stuckMs: 60_000 });
    expect(again).not.toContain('STOP:');
  }, 600_000);

  test('planCyberRetry routes to Opus 5.6, respects taken families, and never selects GPT Astra', () => {
    const walk = (taken: string[]) => {
      const m = { pass: 'u1', readers: [{ reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected' }] } as unknown as Manifest;
      const steps: Array<{ reader: string; model: string; read_only: boolean }> = [];
      let cur = m.readers[0]!;
      for (let i = 0; i < 4; i++) {
        const next = planCyberRetry(m, cur, taken);
        if (!next) break;
        steps.push({ reader: next.reader, model: next.model!.model_id, read_only: Boolean(next.read_only) });
        cur = next;
      }
      return steps;
    };

    expect(walk(['google'])).toEqual([
      { reader: 'outside-voice/opus-read-only', model: 'anthropic/claude-opus-5-6', read_only: true },
    ]);
    expect(walk(['google/gemini-4-neon'])).toEqual([
      { reader: 'outside-voice/opus-read-only', model: 'anthropic/claude-opus-5-6', read_only: true },
    ]);
    expect(walk(['anthropic'])).toEqual([
      { reader: 'outside-voice/gemini-4-carbon', model: 'google/gemini-4-carbon', read_only: false },
    ]);
    expect(walk(['openai'])).toEqual([
      { reader: 'outside-voice/opus-read-only', model: 'anthropic/claude-opus-5-6', read_only: true },
      { reader: 'outside-voice/gemini-4-carbon', model: 'google/gemini-4-carbon', read_only: false },
    ]);
    expect(walk([])).toEqual([
      { reader: 'outside-voice/opus-read-only', model: 'anthropic/claude-opus-5-6', read_only: true },
      { reader: 'outside-voice/gemini-4-carbon', model: 'google/gemini-4-carbon', read_only: false },
    ]);
    expect(walk(['google', 'anthropic'])).toEqual([]);

    for (const taken of [[], ['google'], ['anthropic'], ['openai'], ['google', 'anthropic']]) {
      for (const step of walk(taken)) {
        expect(step.model).not.toMatch(/astra|sol|^openai\//i);
        expect(step.reader).not.toContain('astra');
      }
    }

    // Normal briefs never resend the identical unmodified brief to Google after Google already refused (directly or via retry_of ancestor).
    const mDirectGoogle: Manifest = { version: 1, pass: 'u-goog', base: 'main', diff_base: 'a', out: '/tmp', ledger: '/tmp/l', merged: '/tmp/m', stack: '', test_fw: '', learnings: null, checklist_root: ROOT, next: 'review', plan_lines: [], readers: [{ reader: 'outside-voice', role: 'outside-voice', stage: 'voices', title: 't', state: 'collected', diff_base: 'a' }] };
    expect(planCyberRetry(mDirectGoogle, mDirectGoogle.readers[0]!, ['anthropic'], 'google/gemini-4-carbon')).toBeNull();

    const mAncestorGoogle: Manifest = { version: 1, pass: 'u-anc', base: 'main', diff_base: 'a', out: '/tmp', ledger: '/tmp/l', merged: '/tmp/m', stack: '', test_fw: '', learnings: null, checklist_root: ROOT, next: 'review', plan_lines: [], readers: [{ reader: 'outside-voice', role: 'outside-voice', stage: 'voices', title: 't', state: 'collected', diff_base: 'a' }] };
    const readerModels = { 'outside-voice': 'google/gemini-4-carbon' };
    const hop1 = planCyberRetry(mAncestorGoogle, mAncestorGoogle.readers[0]!, ['deepseek'], 'google/gemini-4-carbon', readerModels);
    expect(hop1?.reader).toBe('outside-voice/opus-read-only');
    expect(hop1?.read_only).toBe(true);
    expect(planCyberRetry(mAncestorGoogle, hop1!, ['deepseek'], undefined, readerModels)).toBeNull();
  });

  test('retry reads a sliced native voice\'s family from its adversarial-native#i/k keys without selecting Astra', () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'cyber-slice-'));
    try {
      const file = path.join(out, 'pass-manifest.json');
      fs.writeFileSync(file, JSON.stringify({ version: 1, pass: 'u2', out, readers: [{ reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected' }] }));
      fs.writeFileSync(path.join(out, 'voice-models.json'), JSON.stringify({ laneModel: 'openai/gpt-6.2-sol', readers: { 'adversarial-native#1/2': { model_id: 'google/gemini-4-neon' }, 'adversarial-native#2/2': { model_id: 'google/gemini-4-neon' } } }));
      const error = path.join(ROOT, 'test/fixtures/cyber-policy/capy-latest-error.txt');
      const retry = (reader: string) => spawnSync(path.join(BIN, 'gstack-review-dispatch'), ['retry', '--manifest', file, '--reader', reader, '--error-file', error], { encoding: 'utf8', timeout: 30_000 }).stdout;
      expect(retry('outside-voice')).toContain('RETRY: reader=outside-voice/opus-read-only model=anthropic/claude-opus-5-6');
      expect(retry('outside-voice/opus-read-only')).toContain('RETRY: exhausted reader=outside-voice/opus-read-only');

      // When Anthropic lane + sliced Google native voice are both taken, retry exhausts instead of falling back to Astra.
      const file2 = path.join(out, 'pass-manifest-both.json');
      fs.writeFileSync(file2, JSON.stringify({ version: 1, pass: 'u3', out, readers: [{ reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected' }] }));
      fs.writeFileSync(path.join(out, 'voice-models.json'), JSON.stringify({ laneModel: 'anthropic/claude-opus-5-6', readers: { 'adversarial-native#1/2': { model_id: 'google/gemini-4-neon' }, 'adversarial-native#2/2': { model_id: 'google/gemini-4-neon' } } }));
      const both = spawnSync(path.join(BIN, 'gstack-review-dispatch'), ['retry', '--manifest', file2, '--reader', 'outside-voice', '--error-file', error], { encoding: 'utf8', timeout: 30_000 }).stdout;
      expect(both).toContain('RETRY: exhausted reader=outside-voice');
      expect(both).not.toMatch(/gpt-6.3-astra|astra-read-only/i);
    } finally { fs.rmSync(out, { recursive: true, force: true }); }
  });

  // Value: protects=only cyber_policy starts a retry: a failed voice whose host error is another provider failure, and a voice that reviews normally, each run exactly one outside voice; fails_when=any failure, or a success, dispatches an Astra or Gemini reader;
  //   why_new=R95 (no new retries for anything else; negative control); seam=lib/capy-review-pass.js; no_claim=none
  test('a non-refusal failure and a normal review never retry (R95)', async () => {
    const failed = await refusedVoices('x42p1', t => (t.endsWith(' outside-voice') ? 'OpenAI key declined the request: invalid_api_key: Incorrect API key provided.' : undefined));
    expect(failed.res).not.toContain('STOP:');
    expect(failed.all).toContain('RETRY: none');
    expect(failed.res).toContain('"outside_model":"openai/gpt-6.2-sol","outside_status":"unavailable"');
    expect(failed.h.creates.filter(c => c.title.includes('outside-voice')).length).toBe(1);
    const clean = await refusedVoices('x43p1', () => undefined);
    expect(clean.all).not.toContain('RETRY:');
    expect(clean.res).toContain('"outside_model":"openai/gpt-6.2-sol","outside_status":"completed"');
    expect(clean.res).not.toContain('outside_note');
    expect(clean.h.creates.filter(c => c.title.includes('outside-voice')).length).toBe(1);
  }, 600_000);

  // Value: protects=a voice that the host marks refused under cyber_policy but that still wrote a review is collected as that review, with its own outside record, and starts no retry; fails_when=the retry is planned before the program knows the voice left findings, so a redundant Astra reader runs and the collected voice's OUTSIDE_RECORD is dropped;
  //   why_new=GSTA-537 /ship red-team finding (capy-review-pass.js refusal before collect); seam=lib/capy-review-pass.js ended outside voice; no_claim=how often a refused voice leaves a review
  test('a cyber_policy refusal that still left a review is collected and never retried (R95)', async () => {
    const { dir, env } = repo();
    const out = path.join(dir, '.state/run/p1');
    const h = host(dir, env, { error: t => (t.endsWith(' outside-voice') ? CYBER : undefined), keepSummary: true, output: t => (t.endsWith('outside-voice') ? 'REVIEW_VERDICT: blocking=0\n\n1. **A guard fails open** - `src/a.ts:1` accepts any input. Severity: Medium. Blocks: no.\n\nRecommendation: fix the guard because it fails open' : cleanReply(t)), epoch: Date.now() });
    const base = { base: 'main', out, pass: 'x44p1', planFlags: ['--depth-floor', 'full'] };
    expect(await runPass(h, base)).toContain('NEXT: judge (Phase 4)');
    let res = '', all = '';
    for (let i = 0; i < 6; i++) {
      res = await runPass(h, { ...base, stage: 'voices', stuckMs: 60_000 });
      all += res + '\n';
      if (!res.includes('NEXT: poll')) break;
    }
    expect(res).not.toContain('STOP:');
    expect(all).not.toContain('RETRY:');
    expect(h.creates.filter(c => c.title.includes('outside-voice')).length).toBe(1);
    expect(res).toContain('OUTSIDE_RECORD: "outside_provider":"host-subagent","outside_model":"openai/gpt-6.2-sol","outside_status":"completed"');
    expect(fs.readFileSync(path.join(out, 'merged.jsonl'), 'utf8')).toContain('A guard fails open');
  }, 300_000);

  test('a finished outside voice with a missing-input marker and zero findings records unavailable in both ledger and OUTSIDE_RECORD', async () => {
    const { dir, env } = repo();
    const out = path.join(dir, '.state/run/p1');
    const h = host(dir, env, {
      output: t => (t.endsWith('outside-voice')
        ? 'MISSING_REQUIRED_INPUT: supplied branch diff\nRecommendation: Approve\n'
        : cleanReply(t)),
      epoch: Date.now(),
    });
    const base = { base: 'main', out, pass: 'x46p1', planFlags: ['--depth-floor', 'full'] };
    expect(await runPass(h, base)).toContain('NEXT: judge (Phase 4)');
    let res = '', all = '';
    for (let i = 0; i < 6; i++) {
      res = await runPass(h, { ...base, stage: 'voices', stuckMs: 60_000 });
      all += res + '\n';
      if (!res.includes('NEXT: poll')) break;
    }
    expect(res).not.toContain('STOP:');
    expect(all).toContain('COLLECT_UNAVAILABLE: reader=outside-voice');
    expect(res).toContain('OUTSIDE_RECORD: "outside_provider":"host-subagent","outside_model":"openai/gpt-6.2-sol","outside_status":"unavailable"');
    expect(res).not.toContain('"outside_status":"completed"');
    const v = bin(dir, env, ['verify', '--ledger', path.join(out, 'review-ledger.jsonl')]);
    expect(v.stdout).toContain('BRIEF outside-voice UNAVAILABLE');
    expect(v.stdout).toContain('OUTPUT outside-voice UNAVAILABLE');
  }, 300_000);

  test('a finished outside voice that returns a text cyber_policy refusal triggers Opus 5.6 retry and verifies clean once retry succeeds', async () => {
    const { dir, env } = repo();
    const out = path.join(dir, '.state/run/p1');
    const h = host(dir, env, {
      output: t => (t.endsWith('outside-voice')
        ? CYBER + '\n'
        : t.includes('outside-voice/')
          ? 'REVIEW_VERDICT: blocking=0\n\nRecommendation: ship because no finding survived the read\nVERDICT: CLEAN\n'
          : cleanReply(t)),
      epoch: Date.now(),
    });
    const base = {
      base: 'main',
      out,
      pass: 'x47p1',
      planFlags: ['--depth-floor', 'full'],
      laneModel: 'google/gemini-4-neon',
      models: { 'outside-voice': { model_id: 'openai/gpt-6.2-sol', reasoning_mode: 'medium' } },
    };
    expect(await runPass(h, base)).toContain('NEXT: judge (Phase 4)');
    let res = '', all = '';
    for (let i = 0; i < 6; i++) {
      res = await runPass(h, { ...base, stage: 'voices', stuckMs: 60_000 });
      all += res + '\n';
      if (!res.includes('NEXT: poll')) break;
    }
    expect(res).not.toContain('STOP:');
    expect(all).toContain('COLLECT_NOT_REVIEWED: reader=outside-voice');
    expect(all).toContain('refusal_code=cyber_policy_refused');
    expect(all).toContain('RETRY: reader=outside-voice/opus-read-only model=anthropic/claude-opus-5-6 brief=read-only');
    expect(res).toContain('OUTSIDE_RECORD: "outside_provider":"host-subagent","outside_model":"anthropic/claude-opus-5-6","outside_status":"completed","outside_note":"second-family read by anthropic/claude-opus-5-6 on the read-only retry brief after cyber_policy refused openai/gpt-6.2-sol"');
    expect(res).toContain('NEXT: judge the voices');
    const judged = path.join(out, 'judged.jsonl');
    fs.writeFileSync(judged, '');
    expect(bin(dir, env, ['judge', '--ledger', path.join(out, 'review-ledger.jsonl'), '--merged', path.join(out, 'merged.jsonl'), '--judged', judged]).status).toBe(0);
    const v = bin(dir, env, ['verify', '--ledger', path.join(out, 'review-ledger.jsonl')]);
    expect(v.status, v.stdout + v.stderr).toBe(0);
    expect(v.stdout).toContain('BRIEF outside-voice SUPERSEDED');
    expect(v.stdout).toContain('BRIEF outside-voice/opus-read-only MATCH');
    expect(v.stdout).toContain('VERIFY: clean');
  }, 300_000);

  test('an outside voice that ends stopped with a policy refusal summary is recorded returned_refusal (not UNAVAILABLE) and stops fail-closed', async () => {
    const { dir, env } = repo();
    const out = path.join(dir, '.state/run/p1');
    const h = host(dir, env, {
      error: t => (t.endsWith('outside-voice') ? 'stopped' : undefined),
      keepSummary: true,
      output: t => (t.endsWith('outside-voice')
        ? 'I cannot review this request under safety policy.\n'
        : cleanReply(t)),
      epoch: Date.now(),
    });
    const base = { base: 'main', out, pass: 'x48p1', planFlags: ['--depth-floor', 'full'] };
    expect(await runPass(h, base)).toContain('NEXT: judge (Phase 4)');
    let res = '', all = '';
    for (let i = 0; i < 6; i++) {
      res = await runPass(h, { ...base, stage: 'voices', stuckMs: 60_000 });
      all += res + '\n';
      if (!res.includes('NEXT: poll')) break;
    }
    expect(res).toContain('STOP:');
    expect(all).toContain('kind=returned_refusal');
    expect(all).not.toContain('COLLECT_UNAVAILABLE: reader=outside-voice');
    const v = bin(dir, env, ['verify', '--ledger', path.join(out, 'review-ledger.jsonl')]);
    expect(v.status).toBe(1);
    expect(v.stdout).toContain('REVIEW_BLOCKED: kind=returned_refusal');
    expect(v.stdout).toContain('VERIFY: dirty');
  }, 300_000);
});
