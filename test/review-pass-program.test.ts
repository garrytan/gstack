/**
 * The Capy pass program against a fake host whose shell is real: staging, reruns, recovery and audit readers.
 * Split from test/review-pass.test.ts; shared fixtures live in test/helpers/review-pass-harness.ts.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promptHash, withWorkspace } from '../lib/review-brief';
import { type Manifest } from '../lib/review-pass';
import { BIN, manifest, repo, host, PROGRAM, runPass, bin } from './helpers/review-pass-harness';

describe('Capy pass program (fake host, real bins)', () => {
  test('gstack-review-dispatch program serves the checked-in file verbatim with its sha', () => {
    const r = spawnSync(path.join(BIN, 'gstack-review-dispatch'), ['program'], { encoding: 'utf8', timeout: 30_000 });
    const [head, body] = r.stdout.split('\n');
    expect(head).toBe('PROGRAM: v1 sha256=' + promptHash(PROGRAM) + ' bytes=' + Buffer.byteLength(PROGRAM));
    expect(JSON.parse(body!)).toBe(PROGRAM);
  });

  test('one pass: specialists, then the Red Team on their collected lines; every prompt is the rendered brief; the ledger verifies clean', async () => {
    const { dir, env } = repo();
    const out = path.join(dir, '.state/run/p1');
    const h = host(dir, env, { output: t => (t.endsWith('specialist-batched') ? 'High: src/a.ts:3 the export is untested' : 'NO FINDINGS') });
    const medium = { model_id: 'anthropic/claude-opus-5-5', reasoning_mode: 'medium' };
    const res = await runPass(h, { base: 'main', out, pass: 'x1p1', planFlags: ['--depth-floor', 'full'], models: { specialist: medium, 'red-team': medium } });
    expect(h.creates.every(c => JSON.stringify(c.model) === JSON.stringify(medium))).toBe(true);
    expect(res).toContain('NEXT: judge (Phase 4)');
    const m = JSON.parse(fs.readFileSync(path.join(out, 'pass-manifest.json'), 'utf8')) as Manifest;
    const active = m.readers.filter(r => r.stage !== 'voices');
    expect(h.creates.map(c => c.title)).toEqual(active.map(r => r.title));
    expect(h.creates.at(-1)!.title).toBe('ship x1p1 red-team');
    for (const r of active) expect(h.creates.find(c => c.title === r.title)!.prompt).toBe(fs.readFileSync(r.file!, 'utf8'));
    expect(h.creates.at(-1)!.prompt).toContain('the export is untested');
    expect(active.every(r => r.state === 'collected')).toBe(true);
    const merged = fs.readFileSync(m.merged, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { id: string; label: string });
    fs.writeFileSync(path.join(out, 'judged.jsonl'), merged.map(l => JSON.stringify({ id: l.id, severity: l.label }) + '\n').join(''));
    expect(bin(dir, env, ['judge', '--ledger', m.ledger, '--merged', m.merged, '--judged', path.join(out, 'judged.jsonl')]).status).toBe(0);
    const v = bin(dir, env, ['verify', '--ledger', m.ledger]);
    expect(v.stdout).toContain('VERIFY: clean briefs=' + active.length);
  }, 180_000);

  test('a pass past its 200 s window returns NEXT: poll and the rerun resumes without creating any reader twice', async () => {
    const { dir, env } = repo();
    const out = path.join(dir, '.state/run/p1');
    const h = host(dir, env, { pollsToFinish: 30 });
    const first = await runPass(h, { base: 'main', out, pass: 'x2p1', planFlags: ['--depth-floor', 'full'], logStart: ['review'] });
    expect(first).toContain('NEXT: poll');
    expect(first).toMatch(/REVIEW_LOG_START: review token=\S+/);
    expect(first).toMatch(/RUNNING: specialist-batched state=created path=1/);
    const created = h.creates.length;
    let res = '';
    for (let i = 0; i < 6 && !res.includes('NEXT: judge'); i++) res = await runPass(h, { base: 'main', out, pass: 'x2p1', planFlags: ['--depth-floor', 'full'], logStart: ['review'] });
    expect(res).toContain('NEXT: judge');
    expect(res).not.toContain('REVIEW_PLAN:');
    expect(res).not.toContain('REVIEW_LOG_START:');
    expect(new Set(h.creates.map(c => c.title)).size).toBe(h.creates.length);
    expect(h.creates.length).toBe(created + 1);
  }, 240_000);

  test('a create whose result was lost is reconciled by title on resume; a create that never ran stops the pass as ambiguous', async () => {
    const { dir, env } = repo();
    let lost = true;
    const h = host(dir, env, { createThrows: t => (t.endsWith('specialist-batched') && lost ? (lost = false, 'after') : undefined) });
    const input = { base: 'main', out: path.join(dir, '.state/run/p1'), pass: 'x3p1', planFlags: ['--depth-floor', 'full'] };
    expect(await runPass(h, input)).toContain('STOP: pass program error: create result lost');
    expect(await runPass(h, input)).toContain('NEXT: judge');
    expect(h.creates.filter(c => c.title === 'ship x3p1 specialist-batched')).toHaveLength(1);

    const b = repo();
    let failBeforeOnce = true;
    const h2 = host(b.dir, b.env, { createThrows: t => (t.endsWith('specialist-batched') && failBeforeOnce ? (failBeforeOnce = false, 'before') : undefined) });
    const input2 = { ...input, out: path.join(b.dir, '.state/run/p1'), pass: 'x4p1' };
    expect(await runPass(h2, input2)).toContain('create lost before it ran');
    const again = await runPass(h2, input2);
    expect(again).toContain('NEXT: judge');
    expect(h2.creates.filter(c => c.title === 'ship x4p1 specialist-batched')).toHaveLength(1);
  }, 240_000);

  test('a failed reader stops the pass before the Red Team; a reader refused at the cap is queued and started later', async () => {
    const { dir, env } = repo();
    const h = host(dir, env, { fail: t => t.endsWith('specialist-batched') });
    const res = await runPass(h, { base: 'main', out: path.join(dir, '.state/run/p1'), pass: 'x5p1', planFlags: ['--depth-floor', 'full'] });
    expect(res).toMatch(/STOP: specialist-batched \(subagent \d+\) failed/);
    expect(h.creates.some(c => c.title.endsWith('red-team'))).toBe(false);

    const b = repo();
    const h2 = host(b.dir, b.env, { reject: t => t.endsWith('specialist-batched') });
    const res2 = await runPass(h2, { base: 'main', out: path.join(b.dir, '.state/run/p1'), pass: 'x6p1', planFlags: ['--depth-floor', 'full'] });
    expect(res2).toContain('DISPATCHED: specialist-batched path=1 queued');
    expect(res2).toContain('NEXT: judge');
    expect(h2.starts).toEqual([[1]]);
  }, 240_000);

  test('an audit reader marked first settles before any specialist starts; its output is returned, never merged', async () => {
    const { dir, env } = repo();
    const out = path.join(dir, '.state/run/p1');
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'coverage.prompt.md'), 'Run Step 7 as written.\n');
    fs.writeFileSync(path.join(out, 'extras.json'), JSON.stringify([{ name: 'coverage', prompt_file: path.join(out, 'coverage.prompt.md'), first: true, model: { model_id: 'anthropic/claude-sonnet-5-5', reasoning_mode: 'low' } }]));
    const h = host(dir, env, { output: t => (t.endsWith('audit/coverage') ? 'Coverage: 80% (one test added)' : 'NO FINDINGS') });
    const res = await runPass(h, { base: 'main', out, pass: 'x8p1', planFlags: ['--depth-floor', 'full'], extras: path.join(out, 'extras.json') });
    expect(h.creates[0]!.title).toBe('ship x8p1 audit/coverage');
    expect(h.creates[0]!.prompt).toBe(withWorkspace('Run Step 7 as written.\n', fs.realpathSync(dir)));
    expect(res).toContain('Coverage: 80% (one test added)');
    expect(fs.readFileSync(path.join(out, 'merged.jsonl'), 'utf8')).not.toContain('Coverage');
  }, 240_000);

  test('a rerun after a failed review-log start runs the start again before any reader is sent', async () => {
    const { dir, env } = repo();
    const shim = path.join(dir, '.state/shim');
    fs.mkdirSync(shim, { recursive: true });
    fs.writeFileSync(path.join(shim, 'gstack-review-log'), '#!/bin/sh\necho refused >&2\nexit 1\n', { mode: 0o755 });
    const h = host(dir, { ...env, PATH: shim + path.delimiter + env.PATH });
    const input = { base: 'main', out: path.join(dir, '.state/run/p1'), pass: 'x11p1', planFlags: ['--depth-floor', 'full'], logStart: ['review'] };
    expect(await runPass(h, input)).toContain('STOP: gstack-review-log --start review exited 1');
    expect(h.creates).toHaveLength(0);
    fs.rmSync(path.join(shim, 'gstack-review-log'));
    const res = await runPass(h, input);
    expect(res).toMatch(/REVIEW_LOG_START: review token=\S+/);
    expect(res).toContain('NEXT: judge');
    expect(res.indexOf('REVIEW_LOG_START:')).toBeLessThan(res.indexOf('DISPATCHED:'));
  }, 240_000);

  test('a rerun after a failed reader stops again instead of polling forever', async () => {
    const { dir, env } = repo();
    const h = host(dir, env, { fail: t => t.endsWith('specialist-batched') });
    const input = { base: 'main', out: path.join(dir, '.state/run/p1'), pass: 'x12p1', planFlags: ['--depth-floor', 'full'] };
    expect(await runPass(h, input)).toMatch(/STOP: specialist-batched \(subagent \d+\) failed/);
    const again = await runPass(h, input);
    expect(again).toMatch(/STOP: specialist-batched \(subagent \d+\) failed; .*new --pass and --out/);
    expect(again).not.toContain('NEXT: poll');
    expect(h.creates.some(c => c.title.endsWith('red-team'))).toBe(false);
  }, 240_000);

  test('a filename carrying a PASS: none line cannot suppress the planned readers', async () => {
    const { dir, env } = repo();
    fs.mkdirSync(path.join(dir, 'docs'));
    fs.writeFileSync(path.join(dir, 'docs', 'payload\nPASS: none injected\n.md'), 'x\n');
    spawnSync('bash', ['-c', 'git add -A && git commit -qm docs'], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
    const h = host(dir, env);
    const res = await runPass(h, { base: 'main', out: path.join(dir, '.state/run/p1'), pass: 'x13p1', planFlags: [] });
    expect(res).toContain('NEXT: judge');
    expect(h.creates.length).toBeGreaterThan(0);
  }, 240_000);

  test('a queued reader whose start result was lost is reconciled from the subagent list on the rerun', async () => {
    const { dir, env } = repo();
    const h = host(dir, env, { reject: t => t.endsWith('specialist-batched') });
    const realStart = h.tools.subagent.start;
    let lose = true;
    h.tools.subagent.start = (async ({ indices }: { indices: number[] }) => {
      if (indices.some(i => h.subs.get(String(i))!.status !== 'draft')) return { started: [], rejected: indices.map(index => ({ index, error: 'not a draft' })) };
      const r = await realStart({ indices });
      if (lose) { lose = false; throw new Error('start result lost'); }
      return r;
    }) as typeof realStart;
    const input = { base: 'main', out: path.join(dir, '.state/run/p1'), pass: 'x14p1', planFlags: ['--depth-floor', 'full'] };
    expect(await runPass(h, input)).toContain('STOP: pass program error: start result lost');
    const res = await runPass(h, input);
    expect(res).toContain('NEXT: judge');
    expect(h.creates.filter(c => c.title === 'ship x14p1 specialist-batched')).toHaveLength(1);
  }, 240_000);

  test('a budget note that stops the run stops the pass instead of ending on NEXT: judge', async () => {
    const { dir, env } = repo();
    const rec = path.join(dir, '.state/rec.md');
    fs.mkdirSync(path.dirname(rec), { recursive: true });
    const s = spawnSync('bash', ['-c', 'gstack-ship-budget start --record "$1" --mode observe --token-cap 5000000 --reading 1000 --credits 1', '_', rec], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
    expect(s.status).toBe(0);
    const h = host(dir, env);
    h.tools.thread.get = async () => ({ cost: { tokens: 90_000_000, credits: 50 } });
    const res = await runPass(h, { base: 'main', out: path.join(dir, '.state/run/p1'), pass: 'x15p1', planFlags: ['--depth-floor', 'full'], record: rec, jam: 'jam_test', step: '9' });
    expect(res).toMatch(/STOP:.*budget/);
    expect(res).not.toContain('NEXT: judge');
  }, 240_000);

  // Value: protects=a host whose thread.get reports cost.dollars and no cost.credits still notes the pass with a credits reading (1,000 credits a dollar); fails_when=the pass passes --credits undefined and its note refuses it;
  //   why_new=Capy's thread.get returned only cost.dollars on 2026-11-17; seam=tools.thread.get stub; no_claim=Capy's own pricing
  test('a host that reports only cost.dollars still notes the pass in credits', async () => {
    const { dir, env } = repo();
    const rec = path.join(dir, '.state/rec.md');
    fs.mkdirSync(path.dirname(rec), { recursive: true });
    expect(spawnSync('bash', ['-c', 'gstack-ship-budget start --record "$1" --mode observe --reading 1000 --credits 1', '_', rec], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
    const h = host(dir, env);
    h.tools.thread.get = async () => ({ cost: { tokens: 2000, dollars: '$0.05' } }) as never;
    const res = await runPass(h, { base: 'main', out: path.join(dir, '.state/run/p1'), pass: 'x15d', planFlags: ['--depth-floor', 'full'], record: rec, jam: 'jam_test', step: '9' });
    expect(res).toMatch(/NOTE: \S+ used=\d+ credits=49 /);
  }, 240_000);

  test('absent or unparseable cost.dollars omits --credits without crashing, while explicit $0.00 preserves credits=0', async () => {
    // Failing input 1: start has credits=10000, before has "$11.00", after has undefined dollars
    {
      const { dir, env } = repo();
      const rec = path.join(dir, '.state/rec.md');
      fs.mkdirSync(path.dirname(rec), { recursive: true });
      expect(spawnSync('bash', ['-c', 'gstack-ship-budget start --record "$1" --mode observe --reading 1000 --credits 10000', '_', rec], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
      const h = host(dir, env);
      let calls = 0;
      h.tools.thread.get = async () => {
        calls++;
        return (calls === 1 ? { cost: { tokens: 2000, dollars: '$11.00' } } : { cost: { tokens: 4000 } }) as never;
      };
      const res = await runPass(h, { base: 'main', out: path.join(dir, '.state/run/p1'), pass: 'syn1', planFlags: ['--depth-floor', 'full'], record: rec, jam: 'jam_syn', step: '9' });
      expect(res).not.toContain('BUDGET_READING_REJECTED');
      expect(res).not.toContain('STOP:');
      expect(res).toContain('NEXT: judge (Phase 4)');
      expect(res).toMatch(/NOTE: 9 used=3000 credits=0 .*readers_tokens=2000/);
      expect(res).not.toContain('readers_credits=');
    }

    // Failing input 2: before has undefined dollars across manifest reload, after has "$12.00"
    {
      const { dir, env } = repo();
      const rec = path.join(dir, '.state/rec.md');
      fs.mkdirSync(path.dirname(rec), { recursive: true });
      expect(spawnSync('bash', ['-c', 'gstack-ship-budget start --record "$1" --mode observe --reading 1000 --credits 10000', '_', rec], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
      const h = host(dir, env);
      let calls = 0;
      h.tools.thread.get = async () => {
        calls++;
        return (calls === 1 ? { cost: { tokens: 2000, dollars: 'N/A' } } : { cost: { tokens: 5000, dollars: '$12.00' } }) as never;
      };
      const res = await runPass(h, { base: 'main', out: path.join(dir, '.state/run/p2'), pass: 'syn2', planFlags: ['--depth-floor', 'full'], record: rec, jam: 'jam_syn', step: '9' });
      expect(res).not.toContain('STOP:');
      expect(res).toContain('NEXT: judge (Phase 4)');
      expect(res).toMatch(/NOTE: 9 used=4000 credits=2000 .*readers_tokens=3000/);
      expect(res).not.toContain('readers_credits=');
    }

    // Valid control: explicit "$0.00" preserves credits=0 and readers_credits=0
    {
      const { dir, env } = repo();
      const rec = path.join(dir, '.state/rec.md');
      fs.mkdirSync(path.dirname(rec), { recursive: true });
      expect(spawnSync('bash', ['-c', 'gstack-ship-budget start --record "$1" --mode observe --reading 1000 --credits 0', '_', rec], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
      const h = host(dir, env);
      let tok = 1000;
      h.tools.thread.get = async () => { tok += 1000; return { cost: { tokens: tok, dollars: '$0.00' } } as never; };
      const res = await runPass(h, { base: 'main', out: path.join(dir, '.state/run/p3'), pass: 'syn3', planFlags: ['--depth-floor', 'full'], record: rec, jam: 'jam_syn', step: '9' });
      expect(res).not.toContain('STOP:');
      expect(res).toMatch(/NOTE: 9 used=\d+ credits=0 .*readers_credits=0/);
    }
  }, 240_000);

  test('Step 14.5 runs as an audit-only pass: its docs reader alone, verbatim, with no reviewer plan', async () => {
    const { dir, env } = repo();
    const out = path.join(dir, '.state/run/docs');
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'docs.prompt.md'), 'Run Step 14.5 as written.\n');
    const extras = [{ name: 'docs', prompt_file: path.join(out, 'docs.prompt.md'), first: true }];
    const h = host(dir, env, { output: t => (t.endsWith('audit/docs') ? 'DOCS: README updated' : 'NO FINDINGS') });
    const res = await runPass(h, { base: 'main', out, pass: 'x16docs', step: '14.5', extras });
    expect(h.creates.map(c => c.title)).toEqual(['ship x16docs audit/docs']);
    expect(h.creates[0]!.prompt).toBe(withWorkspace('Run Step 14.5 as written.\n', fs.realpathSync(dir)));
    expect(res).toContain('DOCS: README updated');
    expect(res).toContain('NEXT: apply the docs audit (Step 14.5)');
    expect(bin(dir, env, ['pass', '--base', 'main', '--out', path.join(dir, '.state/run/d2'), '--pass', 'x16b', '--audit-only']).status).not.toBe(0);
  }, 240_000);

  // Value: protects=Step 14.5's docs audit runs on the owner's agent_model at low effort, today's Sonnet 5.5 low when no preference is set, and an extras model still wins; fails_when=the audit-only pass ignores preferences.yaml (GST-1439: Opus crews audited on Sonnet), a missing file changes the default, or a given model is overwritten;
  //   why_new=the audit model was a prose hard-code the driver copied into extras; seam=gstack-review-dispatch pass --audit-only; no_claim=reviewer passes and Steps 7 and 8, which keep their own models
  test('the audit-only docs reader defaults to the owner agent_model at low effort; a given model wins', () => {
    const { dir, env } = repo();
    const prompt = path.join(dir, '.state/docs.prompt.md');
    fs.mkdirSync(path.dirname(prompt), { recursive: true });
    fs.writeFileSync(prompt, 'Run Step 14.5 as written.\n');
    const prefs = path.join(dir, '.state/preferences.yaml');
    fs.writeFileSync(prefs, 'agent_model: opus\n');
    const audit = (id: string, e: NodeJS.ProcessEnv, model?: object) => {
      const extras = path.join(dir, `.state/${id}.json`);
      fs.writeFileSync(extras, JSON.stringify([{ name: 'docs', prompt_file: prompt, first: true, ...(model ? { model } : {}) }]));
      const out = path.join(dir, '.state/run', id);
      const r = bin(dir, e, ['pass', '--base', 'main', '--out', out, '--pass', id, '--audit-only', '--extras', extras]);
      expect(r.status, r.stderr).toBe(0);
      return { stdout: r.stdout, model: JSON.parse(fs.readFileSync(path.join(out, 'pass-manifest.json'), 'utf8')).readers[0].model };
    };
    const { GSTACK_PREFERENCES_FILE: _, ...noFile } = env;
    const opus = audit('d-opus', { ...env, GSTACK_PREFERENCES_FILE: prefs });
    expect(opus.model).toEqual({ model_id: 'anthropic/claude-opus-5-5', reasoning_mode: 'low' });
    expect(opus.stdout).toContain('AUDIT_MODEL: anthropic/claude-opus-5-5 reasoning=low (agent_model');
    expect(audit('d-none', noFile).model).toEqual({ model_id: 'anthropic/claude-sonnet-5-5', reasoning_mode: 'low' });
    const given = { model_id: 'anthropic/claude-haiku-5-5', reasoning_mode: 'low' };
    expect(audit('d-given', { ...env, GSTACK_PREFERENCES_FILE: prefs }, given).model).toEqual(given);
    // Value: protects=agent_model host leaves the model to the lane and an unusable value falls back to Sonnet 5.5 low; fails_when=host is sent as a model or a bad value aborts the pass; why_new=only opus/none/given rows existed; seam=none; no_claim=none beyond protects
    fs.writeFileSync(prefs, 'agent_model: host\n');
    const host = audit('d-host', { ...env, GSTACK_PREFERENCES_FILE: prefs });
    expect(host.model).toBeUndefined();
    expect(host.stdout).toContain('AUDIT_MODEL: host');
    fs.writeFileSync(prefs, 'agent_model: not a model!\n');
    const bad = audit('d-bad', { ...env, GSTACK_PREFERENCES_FILE: prefs });
    expect(bad.model).toEqual({ model_id: 'anthropic/claude-sonnet-5-5', reasoning_mode: 'low' });
    expect(bad.stdout).toContain('ignored)');
  }, 240_000);

  // Value: protects=Steps 7 and 8's audit readers ride the reviewer pass on the owner's agent_model at low effort, Sonnet 5.5 low with no preference, and a given model wins; fails_when=the reviewer pass leaves an audit extra with no model, so it inherits the lane's model and effort, or the Capy skill's Sonnet hard-code comes back (GST-1449);
  //   why_new=only the audit-only pass (Step 14.5) resolved AUDIT_MODEL; seam=gstack-review-dispatch pass with --extras; no_claim=reviewers and Step 11's voices, which keep their own models
  test('Steps 7 and 8 audit extras on a reviewer pass default to the owner agent_model at low effort; a given model wins', () => {
    const { dir, env } = repo();
    const prompt = path.join(dir, '.state/audit.prompt.md');
    fs.mkdirSync(path.dirname(prompt), { recursive: true });
    fs.writeFileSync(prompt, 'Run the audit as written.\n');
    const prefs = path.join(dir, '.state/preferences.yaml');
    fs.writeFileSync(prefs, 'agent_model: opus\n');
    const given = { model_id: 'anthropic/claude-haiku-5-5', reasoning_mode: 'low' };
    const run = (id: string, e: NodeJS.ProcessEnv) => {
      const extras = path.join(dir, `.state/${id}.json`);
      fs.writeFileSync(extras, JSON.stringify([{ name: 'coverage', prompt_file: prompt, first: true }, { name: 'plan', prompt_file: prompt }, { name: 'given', prompt_file: prompt, model: given }]));
      const out = path.join(dir, '.state/run', id);
      const r = bin(dir, e, ['pass', '--base', 'main', '--out', out, '--pass', id, '--extras', extras, '--', '--depth-floor', 'full']);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      const readers = JSON.parse(fs.readFileSync(path.join(out, 'pass-manifest.json'), 'utf8')).readers as { reader: string; model?: object }[];
      return { stdout: r.stdout, model: (n: string) => readers.find(x => x.reader === `audit/${n}`)!.model };
    };
    const opus = run('a-opus', { ...env, GSTACK_PREFERENCES_FILE: prefs });
    expect([opus.model('coverage'), opus.model('plan')]).toEqual([{ model_id: 'anthropic/claude-opus-5-5', reasoning_mode: 'low' }, { model_id: 'anthropic/claude-opus-5-5', reasoning_mode: 'low' }]);
    expect(opus.model('given')).toEqual(given);
    expect(opus.stdout).toContain('AUDIT_MODEL: anthropic/claude-opus-5-5 reasoning=low (agent_model');
    const { GSTACK_PREFERENCES_FILE: _, ...noFile } = env;
    expect(run('a-none', noFile).model('plan')).toEqual({ model_id: 'anthropic/claude-sonnet-5-5', reasoning_mode: 'low' });
  }, 240_000);

  // Value: protects=a pass id typed in capitals is read as its lowercase id, so the manifest, its titles and a resume agree, and an id with other characters is still refused naming the rule; fails_when=--pass P1 is refused as a missing flag (gstack-evals#191 /ship), a capitalized resume of p1 reads as another pass, or p_1 is accepted;
  //   why_new=the id was matched case-sensitively and its refusal read as a missing flag; seam=gstack-review-dispatch pass; no_claim=the reviewer plan, which --audit-only skips
  test('pass reads its id as lowercase; an id with other characters is still refused with the rule', () => {
    const { dir, env } = repo();
    const out = path.join(dir, '.state/run/docs');
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'docs.prompt.md'), 'Run Step 14.5 as written.\n');
    const extras = path.join(dir, '.state/extras.json');
    fs.writeFileSync(extras, JSON.stringify([{ name: 'docs', prompt_file: path.join(out, 'docs.prompt.md'), first: true }]));
    const args = (id: string) => ['pass', '--base', 'main', '--out', out, '--pass', id, '--audit-only', '--extras', extras];
    const upper = bin(dir, env, args('Docs-P1'));
    expect(upper.status, upper.stderr).toBe(0);
    expect(upper.stdout).toContain(`MANIFEST: file=${path.join(out, 'pass-manifest.json')} pass=docs-p1 readers=1 audit-only`);
    const m = JSON.parse(fs.readFileSync(path.join(out, 'pass-manifest.json'), 'utf8'));
    expect([m.pass, m.readers[0].title]).toEqual(['docs-p1', 'ship docs-p1 audit/docs']);
    const resumed = bin(dir, env, args('docs-p1'));
    expect([resumed.status, resumed.stdout.includes('pass=docs-p1 readers=1 resumed')]).toEqual([0, true]);
    for (const bad of ['p_1', 'p 1', 'p1/']) {
      const r = bin(dir, env, args(bad));
      expect([r.status, r.stderr.trim()]).toEqual([2, `gstack-review-dispatch pass: --pass ${JSON.stringify(bad)} is not a pass id: use letters, digits and dashes (read as lowercase, so P1 is p1)`]);
    }
  }, 120_000);

  // Value: protects=two-line --fix-range start output stores only the UUID in pass-manifest.json and malformed start output stops before recording or dispatching; fails_when=capy-review-pass.js writes multi-line start stdout into log_starts or accepts malformed start lines;
  //   why_new=gstack-review-log --start review --fix-range prints two lines and capy-review-pass.js trimmed full stdout into --token; seam=lib/capy-review-pass.js logStart parsing; no_claim=branch-review-starts cap resume at rounds === cap
  test('--fix-range start output stores only the clean UUID in pass-manifest.json across multi-poll resume and red-team staging, and rejects malformed start output', async () => {
    const { dir, env } = repo();
    const h1 = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, env, encoding: 'utf8', timeout: 30_000 }).stdout.trim();

    // Seed a completed fixing standalone review so real gstack-review-log --start review --fix-range emits <uuid>\nFIX_BASE=<h1>
    const s1 = spawnSync(path.join(BIN, 'gstack-review-log'), ['--start', 'review'], { cwd: dir, env, encoding: 'utf8', timeout: 30_000 });
    expect(s1.status, s1.stderr).toBe(0);
    const p1Token = s1.stdout.trim();
    fs.appendFileSync(path.join(dir, 'src/a.ts'), 'export const fixed = true;\n');
    const p1Finish = spawnSync(path.join(BIN, 'gstack-review-log'), [
      '--finish', p1Token,
      JSON.stringify({
        skill: 'review', completed: true, converged: false, status: 'issues_found',
        findings: [{ fingerprint: 'src/a.ts:1:bug', severity: 'CRITICAL', action: 'fixed', blocking: true }],
      }),
    ], { cwd: dir, env, encoding: 'utf8', timeout: 30_000 });
    expect(p1Finish.status, p1Finish.stderr).toBe(0);
    expect(spawnSync('bash', ['-c', 'git add -A && git commit -qm fix-r1'], { cwd: dir, env, encoding: 'utf8', timeout: 30_000 }).status).toBe(0);

    // Multi-poll pass with logStart: ['review --fix-range'] must keep pass-manifest.json clean, resume across polls, and stage red-team
    const p2Out = path.join(dir, '.state/run/p2');
    const hP2 = host(dir, env, { pollsToFinish: 20 });
    const p2Input = {
      base: 'main', out: p2Out, pass: 'p2',
      planFlags: ['--depth-floor', 'full'],
      logStart: ['review --fix-range'],
    };
    const firstPoll = await runPass(hP2, p2Input);
    expect(firstPoll).toContain('NEXT: poll');
    const startMatch = new RegExp(`^REVIEW_LOG_START: review --fix-range token=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) FIX_BASE=${h1}$`, 'im').exec(firstPoll);
    expect(startMatch, firstPoll).not.toBeNull();
    const emittedToken = startMatch![1]!;
    const mAfterFirst = JSON.parse(fs.readFileSync(path.join(p2Out, 'pass-manifest.json'), 'utf8')) as Manifest & { log_starts?: Record<string, string> };
    const storedToken = mAfterFirst.log_starts?.['pass:review --fix-range'] ?? '';
    expect(storedToken).toBe(emittedToken);
    expect(storedToken).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(storedToken).not.toContain('\n');
    expect(storedToken).not.toContain('FIX_BASE=');

    let p2Res = firstPoll;
    for (let i = 0; i < 8 && !p2Res.includes('NEXT: judge'); i++) {
      p2Res = await runPass(hP2, p2Input);
      expect(p2Res).not.toContain('REVIEW_LOG_START:');
    }
    expect(p2Res).toContain('NEXT: judge (Phase 4)');
    expect(p2Res).not.toContain('STOP:');
    expect(hP2.creates.some(c => c.title === 'ship p2 red-team')).toBe(true);

    // Stored UUID finishes cleanly via real gstack-review-log --finish
    const p2Finish = spawnSync(path.join(BIN, 'gstack-review-log'), [
      '--finish', storedToken,
      JSON.stringify({ skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: true, status: 'clean', findings: [] }),
    ], { cwd: dir, env, encoding: 'utf8', timeout: 30_000 });
    expect(p2Finish.status, p2Finish.stderr).toBe(0);

    // Negative controls: malformed start output must STOP before recording log_starts or dispatching subagents
    const badCases: ReadonlyArray<readonly [string, string, string]> = [
      ['non-uuid-multiline', 'review --fix-range', `printf 'not-a-uuid\\nFIX_BASE=${h1}\\n'`],
      ['uuid-with-garbage-line', 'review --fix-range', `printf '11111111-1111-4111-8111-111111111111\\nunexpected-extra\\n'`],
      ['empty-output', 'review --fix-range', 'true'],
      ['fix-range-missing-base', 'review --fix-range', `printf '11111111-1111-4111-8111-111111111111\\n'`],
      ['fix-range-bad-sha-len', 'review --fix-range', `printf '11111111-1111-4111-8111-111111111111\\nFIX_BASE=${'a'.repeat(45)}\\n'`],
      ['three-lines', 'review --fix-range', `printf '11111111-1111-4111-8111-111111111111\\nFIX_BASE=${h1}\\nextra\\n'`],
      ['unexpected-fix-base-without-flag', 'review', `printf '11111111-1111-4111-8111-111111111111\\nFIX_BASE=${h1}\\n'`],
    ];
    for (const [label, logEntry, body] of badCases) {
      const badRepo = repo();
      const shim = path.join(badRepo.dir, '.state/shim-' + label);
      fs.mkdirSync(shim, { recursive: true });
      fs.writeFileSync(path.join(shim, 'gstack-review-log'), `#!/bin/sh\n${body}\nexit 0\n`, { mode: 0o755 });
      const badH = host(badRepo.dir, { ...badRepo.env, PATH: shim + path.delimiter + badRepo.env.PATH });
      const badOut = path.join(badRepo.dir, '.state/run/bad-' + label);
      const badRes = await runPass(badH, {
        base: 'main', out: badOut, pass: 'p1', planFlags: ['--depth-floor', 'full'], logStart: [logEntry],
      });
      expect(badRes, label).toContain('STOP: gstack-review-log --start ' + logEntry + ' returned malformed start output:');
      expect(badH.creates, label).toHaveLength(0);
      const badMf = JSON.parse(fs.readFileSync(path.join(badOut, 'pass-manifest.json'), 'utf8')) as { log_starts?: Record<string, string> };
      expect(badMf.log_starts?.['pass:' + logEntry], label).toBeUndefined();
    }
  }, 240_000);

  // Value: protects=lib/capy-review-pass.js observes live USD cost via tools.thread.get('this') even when input.record/input.jam are omitted, injects GSTACK_OBJECTIVE_LIST_COST_USD and GSTACK_OBJECTIVE_CHARGED_COST_USD before pass and stage while preserving caller env overrides and fail-soft harness behavior, and emits an explicit BUDGET_NOTE: skipped line when input.record/input.step are missing;
  //   fails_when=cost env vars remain unset when input.record is omitted, caller env overrides are clobbered, a throwing thread.get breaks the pass, or budget note skips silently;
  //   seam=lib/capy-review-pass.js reading(), costEnv(), passCmd, stage, budget note; no_claim=live Capy billing backend
  test('injects live USD cost env vars before pass/stage without input.record, respects explicit env overrides, fails soft on thread.get errors, and emits BUDGET_NOTE skipped', async () => {
    const makeDispatchSpy = (dir: string, baseEnv: NodeJS.ProcessEnv, label: string) => {
      const spyDir = path.join(dir, '.state/spy-' + label);
      const logFile = path.join(spyDir, 'env.jsonl');
      fs.mkdirSync(spyDir, { recursive: true });
      const shimPath = path.join(spyDir, 'gstack-review-dispatch');
      const realBin = path.join(BIN, 'gstack-review-dispatch');
      fs.writeFileSync(
        shimPath,
        [
          '#!/bin/sh',
          'printf \'{"sub":"%s","list":"%s","charged":"%s"}\\n\' "$1" "${GSTACK_OBJECTIVE_LIST_COST_USD-}" "${GSTACK_OBJECTIVE_CHARGED_COST_USD-}" >> ' + JSON.stringify(logFile),
          'exec ' + JSON.stringify(realBin) + ' "$@"',
        ].join('\n') + '\n',
        { mode: 0o755 },
      );
      const cleanEnv: NodeJS.ProcessEnv = { ...baseEnv, PATH: spyDir + path.delimiter + baseEnv.PATH };
      delete cleanEnv.GSTACK_OBJECTIVE_LIST_COST_USD;
      delete cleanEnv.GSTACK_OBJECTIVE_CHARGED_COST_USD;
      delete cleanEnv.GSTACK_OBJECTIVE_COST_USD;
      const readSpy = () =>
        fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as { sub: string; list: string; charged: string });
      return { env: cleanEnv, readSpy };
    };

    // 1. Omitted input.record and input.jam: queries thread_id='this', injects list/charged USD before pass & stage, emits explicit BUDGET_NOTE skipped
    {
      const { dir, env: rawEnv } = repo();
      const { env, readSpy } = makeDispatchSpy(dir, rawEnv, 'default');
      const h = host(dir, env);
      const seenIds: string[] = [];
      let call = 0;
      (h.tools.thread as { get: (a: { thread_id: string }) => Promise<unknown> }).get = async ({ thread_id }) => {
        seenIds.push(thread_id);
        call++;
        return { cost: { tokens: 1000 * call, dollars: call === 1 ? '$42.50' : '$48.75', charged_dollars: '$1.25' } };
      };
      const res = await runPass(h, { base: 'main', out: path.join(dir, '.state/run/p1'), pass: 'cost1', planFlags: ['--depth-floor', 'full'] });
      expect(res).toContain('NEXT: judge (Phase 4)');
      expect(res).toContain('BUDGET_NOTE: skipped (missing input.record/input.step)');
      expect(seenIds.length).toBeGreaterThanOrEqual(2);
      expect(seenIds.every(id => id === 'this')).toBe(true);
      const calls = readSpy();
      expect(calls.find(c => c.sub === 'pass')).toEqual({ sub: 'pass', list: '42.5', charged: '1.25' });
      expect(calls.find(c => c.sub === 'stage')).toEqual({ sub: 'stage', list: '48.75', charged: '1.25' });
    }

    // 2. Explicit caller env override wins over tools.thread.get reading
    {
      const { dir, env: rawEnv } = repo();
      const { env, readSpy } = makeDispatchSpy(dir, rawEnv, 'override');
      const overriddenEnv: NodeJS.ProcessEnv = {
        ...env,
        GSTACK_OBJECTIVE_LIST_COST_USD: '12.34',
        GSTACK_OBJECTIVE_CHARGED_COST_USD: '0.50',
      };
      const h = host(dir, overriddenEnv);
      h.tools.thread.get = async () => ({ cost: { tokens: 5000, dollars: '$99.00', charged_dollars: '$7.00' } }) as never;
      const res = await runPass(h, { base: 'main', out: path.join(dir, '.state/run/p1'), pass: 'cost2', planFlags: ['--depth-floor', 'full'] });
      expect(res).toContain('NEXT: judge (Phase 4)');
      expect(readSpy().find(c => c.sub === 'pass')).toEqual({ sub: 'pass', list: '12.34', charged: '0.50' });
    }

    // 3. Pass 1/2 stay fail-soft when tools.thread.get throws without input.jam and never poison dispatch env
    {
      const { dir, env: rawEnv } = repo();
      const { env, readSpy } = makeDispatchSpy(dir, rawEnv, 'failsoft');
      const rec = path.join(dir, '.state/rec.md');
      fs.mkdirSync(path.dirname(rec), { recursive: true });
      const h = host(dir, env);
      h.tools.thread.get = async () => { throw new Error('thread API unavailable'); };
      const res = await runPass(h, { base: 'main', out: path.join(dir, '.state/run/p1'), pass: 'cost3', planFlags: ['--depth-floor', 'full'], record: rec, step: '9' });
      expect(res).not.toContain('STOP:');
      expect(res).toContain('NEXT: judge (Phase 4)');
      expect(res).toContain('BUDGET_NOTE: skipped (missing input.jam)');
      expect(readSpy().find(c => c.sub === 'pass')).toEqual({ sub: 'pass', list: '', charged: '' });
    }

    // 4. Omitting input.jam with record+step on a capped ledger never feeds thread_id='this' into ship-budget
    {
      const { dir, env: rawEnv } = repo();
      const { env } = makeDispatchSpy(dir, rawEnv, 'nojam-capped');
      const rec = path.join(dir, '.state/rec.md');
      fs.mkdirSync(path.dirname(rec), { recursive: true });
      const started = spawnSync(path.join(BIN, 'gstack-ship-budget'), ['start', '--mode', 'observe', '--record', rec, '--token-cap', '5M', '--reading', '1000'], { cwd: dir, env, encoding: 'utf8', timeout: 30_000 });
      expect(started.status, started.stderr).toBe(0);
      const h = host(dir, env);
      h.tools.thread.get = async () => ({ cost: { tokens: 90_000_000, dollars: '$12.00', charged_dollars: '$1.00' } }) as never;
      const res = await runPass(h, { base: 'main', out: path.join(dir, '.state/run/p1'), pass: 'cost4', planFlags: ['--depth-floor', 'full'], record: rec, step: '9' });
      expect(res).not.toContain('STOP:');
      expect(res).toContain('BUDGET_NOTE: skipped (missing input.jam)');
      expect(res).toContain('NEXT: judge (Phase 4)');
    }

    // 5a. Metered run (record+step+jam) still enforces --token-cap when initial reading fails transiently
    {
      const { dir, env: rawEnv } = repo();
      const { env } = makeDispatchSpy(dir, rawEnv, 'metered-transient');
      const rec = path.join(dir, '.state/rec.md');
      fs.mkdirSync(path.dirname(rec), { recursive: true });
      const started = spawnSync(path.join(BIN, 'gstack-ship-budget'), ['start', '--mode', 'observe', '--record', rec, '--token-cap', '5M', '--reading', '1000'], { cwd: dir, env, encoding: 'utf8', timeout: 30_000 });
      expect(started.status, started.stderr).toBe(0);
      const h = host(dir, env);
      let calls = 0;
      h.tools.thread.get = async () => {
        calls++;
        if (calls <= 3) throw new Error('transient thread error');
        return { cost: { tokens: 20_000_000, dollars: '$20.00', charged_dollars: '$2.00' } } as never;
      };
      const out5a = path.join(dir, '.state/run/p1');
      const res = await runPass(h, { base: 'main', out: out5a, pass: 'cost5a', planFlags: ['--depth-floor', 'full'], record: rec, step: '9', jam: 'jam_metered' });
      const mf5a = JSON.parse(fs.readFileSync(path.join(out5a, 'pass-manifest.json'), 'utf8')) as { before?: unknown };
      expect(mf5a.before).toBeUndefined();
      expect(res).not.toContain('readers_tokens=');
      expect(res).toContain('STOP:');
      expect(res).toContain('budget_exhausted');
      expect(res).not.toContain('NEXT: judge');
    }

    // 5b. Metered run (record+step+jam) fails closed via BUDGET_READING_MISSING when reading fails at pass end
    {
      const { dir, env: rawEnv } = repo();
      const { env } = makeDispatchSpy(dir, rawEnv, 'metered-endfail');
      const rec = path.join(dir, '.state/rec.md');
      fs.mkdirSync(path.dirname(rec), { recursive: true });
      const started = spawnSync(path.join(BIN, 'gstack-ship-budget'), ['start', '--mode', 'observe', '--record', rec, '--token-cap', '50M', '--reading', '1000'], { cwd: dir, env, encoding: 'utf8', timeout: 30_000 });
      expect(started.status, started.stderr).toBe(0);
      const h = host(dir, env);
      h.tools.thread.get = async () => { throw new Error('thread API down'); };
      const res = await runPass(h, { base: 'main', out: path.join(dir, '.state/run/p1'), pass: 'cost5b', planFlags: ['--depth-floor', 'full'], record: rec, step: '9', jam: 'jam_metered' });
      expect(res).toContain('BUDGET_READING_MISSING');
      expect(res).toContain('STOP: gstack-ship-budget note exited 2');
      expect(res).not.toContain('NEXT: judge');
    }

    // 6. Single-var overrides (LIST or legacy COST_USD) suppress live charged_dollars; $0.00 formats as '0' and negative dollars are omitted
    {
      const { dir, env: rawEnv } = repo();
      const { env, readSpy } = makeDispatchSpy(dir, rawEnv, 'single-override');
      const h = host(dir, { ...env, GSTACK_OBJECTIVE_LIST_COST_USD: '25' });
      h.tools.thread.get = async () => ({ cost: { tokens: 5000, dollars: '$180.00', charged_dollars: '$180.00' } }) as never;
      const res = await runPass(h, { base: 'main', out: path.join(dir, '.state/run/p1'), pass: 'cost6a', planFlags: ['--depth-floor', 'full'] });
      expect(res).toContain('NEXT: judge (Phase 4)');
      expect(readSpy().find(c => c.sub === 'pass')).toEqual({ sub: 'pass', list: '25', charged: '' });
    }
    {
      const { dir, env: rawEnv } = repo();
      const { env, readSpy } = makeDispatchSpy(dir, rawEnv, 'legacy-override');
      const h = host(dir, { ...env, GSTACK_OBJECTIVE_COST_USD: '19.5' });
      h.tools.thread.get = async () => ({ cost: { tokens: 5000, dollars: '$180.00', charged_dollars: '$180.00' } }) as never;
      const res = await runPass(h, { base: 'main', out: path.join(dir, '.state/run/p1'), pass: 'cost6b', planFlags: ['--depth-floor', 'full'] });
      expect(res).toContain('NEXT: judge (Phase 4)');
      expect(readSpy().find(c => c.sub === 'pass')).toEqual({ sub: 'pass', list: '', charged: '' });
    }
    {
      const { dir, env: rawEnv } = repo();
      const { env, readSpy } = makeDispatchSpy(dir, rawEnv, 'zero-neg');
      const h = host(dir, env);
      h.tools.thread.get = async () => ({ cost: { tokens: 5000, dollars: '$0.00', charged_dollars: '-5.00' } }) as never;
      const res = await runPass(h, { base: 'main', out: path.join(dir, '.state/run/p1'), pass: 'cost6c', planFlags: ['--depth-floor', 'full'] });
      expect(res).toContain('NEXT: judge (Phase 4)');
      expect(readSpy().find(c => c.sub === 'pass')).toEqual({ sub: 'pass', list: '0', charged: '' });
    }
    // 6d. Whitespace-only caller env var does not suppress live USD export
    {
      const { dir, env: rawEnv } = repo();
      const { env, readSpy } = makeDispatchSpy(dir, rawEnv, 'ws-env');
      const h = host(dir, { ...env, GSTACK_OBJECTIVE_LIST_COST_USD: '   ' });
      h.tools.thread.get = async () => ({ cost: { tokens: 5000, dollars: '$77.50', charged_dollars: '$2.25' } }) as never;
      const res = await runPass(h, { base: 'main', out: path.join(dir, '.state/run/p1'), pass: 'cost6d', planFlags: ['--depth-floor', 'full'] });
      expect(res).toContain('NEXT: judge (Phase 4)');
      expect(readSpy().find(c => c.sub === 'pass')).toEqual({ sub: 'pass', list: '77.5', charged: '2.25' });
    }

    // 7. Mismatched pass id and transient PR_HISTORY_UNAVAILABLE/PR_HISTORY_PERSIST_FAILED never kill active subagents
    {
      const { dir, env } = repo();
      const out = path.join(dir, '.state/run/p1');
      const h = host(dir, env, { hang: () => true });
      const r1 = await runPass(h, { base: 'main', out, pass: 'p1', budgetMs: 1, tickMs: 1, planFlags: ['--depth-floor', 'full'] });
      expect(r1).toContain('NEXT: poll');
      expect(h.creates.length).toBe(1);
      expect(h.stops).toEqual([]);

      // Mismatched pass id on same --out must not stop p1's running subagent
      const rWrong = await runPass(h, { base: 'main', out, pass: 'p2', planFlags: ['--depth-floor', 'full'] });
      expect(rWrong).toContain('STOP:');
      expect(h.stops).toEqual([]);

      // Transient multi-line PR_HISTORY_UNAVAILABLE (rounds < cap) on pass must not stop p1's running subagent
      const shimDir = path.join(dir, '.state/shim-transient');
      fs.mkdirSync(shimDir, { recursive: true });
      const shimPath = path.join(shimDir, 'gstack-review-dispatch');
      fs.writeFileSync(
        shimPath,
        '#!/usr/bin/env bash\n'
        + 'if [ "$1" = "pass" ]; then printf "PR_HISTORY_UNAVAILABLE: branch=feat rounds=1/2 (hosted PR history check failed: gh auth login\\nAlternatively set GH_TOKEN)\\n"; exit 3; fi\n'
        + 'exec ' + JSON.stringify(path.join(BIN, 'gstack-review-dispatch')) + ' "$@"\n',
        { mode: 0o755 },
      );
      const hShim = host(dir, { ...env, PATH: shimDir + path.delimiter + env.PATH });
      const rTrans = await runPass(hShim, { base: 'main', out, pass: 'p1', planFlags: ['--depth-floor', 'full'] });
      expect(rTrans).toContain('STOP: PR_HISTORY_UNAVAILABLE:');
      expect(rTrans).toContain('existing active subagent(s) 1 left running');
      expect(rTrans).not.toContain('zero prompts or subagents dispatched');
      expect(hShim.stops).toEqual([]);

      // Transient STOP_RECORD: reason=PR_HISTORY_PERSIST_FAILED (rounds < cap) preserves subagents
      fs.writeFileSync(
        shimPath,
        '#!/usr/bin/env bash\n'
        + 'if [ "$1" = "pass" ]; then echo "STOP_RECORD: reason=PR_HISTORY_PERSIST_FAILED (discovered PR review history could not be persisted: EACCES)"; exit 3; fi\n'
        + 'exec ' + JSON.stringify(path.join(BIN, 'gstack-review-dispatch')) + ' "$@"\n',
        { mode: 0o755 },
      );
      const rPersist1 = await runPass(hShim, { base: 'main', out, pass: 'p1', planFlags: ['--depth-floor', 'full'] });
      expect(rPersist1).toContain('STOP: PR_HISTORY_PERSIST_FAILED:');
      expect(rPersist1).toContain('existing active subagent(s) 1 left running');
      expect(hShim.stops).toEqual([]);

      // PR_ROUND_CAP with mismatched pass id must NOT stop p1's running subagent (exercises manifestOwned false)
      fs.writeFileSync(
        shimPath,
        '#!/usr/bin/env bash\n'
        + 'if [ "$1" = "pass" ]; then echo "PR_ROUND_CAP: branch=feat rounds=3/2 (objective_cost_ceiling_reached)"; exit 3; fi\n'
        + 'exec ' + JSON.stringify(path.join(BIN, 'gstack-review-dispatch')) + ' "$@"\n',
        { mode: 0o755 },
      );
      const rMismatchCap = await runPass(hShim, { base: 'main', out, pass: 'p9', planFlags: ['--depth-floor', 'full'] });
      expect(rMismatchCap).toContain('STOP: PR_ROUND_CAP:');
      expect(rMismatchCap).toContain('zero prompts or subagents dispatched');
      expect(hShim.stops).toEqual([]);

      // Unmatched intent reader (empty subagent.list) reports unresolvedIntents instead of zero prompts dispatched
      const mfPath7 = path.join(out, 'pass-manifest.json');
      const mf7 = JSON.parse(fs.readFileSync(mfPath7, 'utf8')) as { readers: Array<Record<string, unknown>> };
      const sp7 = mf7.readers.find(x => x.stage === 'specialists')!;
      sp7.state = 'intent';
      delete sp7.path;
      fs.writeFileSync(mfPath7, JSON.stringify(mf7));
      hShim.tools.subagent.list = (async () => ({ tasks: [] })) as never;
      const rUnres = await runPass(hShim, { base: 'main', out, pass: 'p1', planFlags: ['--depth-floor', 'full'] });
      expect(rUnres).toContain('STOP: PR_ROUND_CAP:');
      expect(rUnres).toContain('unresolved intent reader(s) specialist-batched');
      expect(rUnres).not.toContain('zero prompts or subagents dispatched');

      // Standalone AMBIGUOUS_REVIEW_START (rounds < cap, no PR_ROUND_CAP) preserves active subagents
      sp7.state = 'created';
      sp7.path = '1';
      fs.writeFileSync(mfPath7, JSON.stringify(mf7));
      fs.writeFileSync(
        shimPath,
        '#!/usr/bin/env bash\n'
        + 'if [ "$1" = "pass" ]; then echo "AMBIGUOUS_REVIEW_START: unconsumed start on branch"; exit 3; fi\n'
        + 'exec ' + JSON.stringify(path.join(BIN, 'gstack-review-dispatch')) + ' "$@"\n',
        { mode: 0o755 },
      );
      const rAmbig = await runPass(hShim, { base: 'main', out, pass: 'p1', planFlags: ['--depth-floor', 'full'] });
      expect(rAmbig).toContain('STOP: AMBIGUOUS_REVIEW_START:');
      expect(rAmbig).toContain('existing active subagent(s) 1 left running');
      expect(hShim.stops).toEqual([]);

      // Informational REVIEW_EVIDENCE on non-cap error (e.g. REVIEW_DIFF_TOO_LARGE) preserves real stderr, never AMBIGUOUS_REVIEW_START
      fs.writeFileSync(
        shimPath,
        '#!/usr/bin/env bash\n'
        + 'if [ "$1" = "pass" ]; then echo "REVIEW_EVIDENCE: none head=abc tree=def"; echo "REVIEW_DIFF_TOO_LARGE: diff exceeds 2MB" >&2; exit 2; fi\n'
        + 'exec ' + JSON.stringify(path.join(BIN, 'gstack-review-dispatch')) + ' "$@"\n',
        { mode: 0o755 },
      );
      const rNonCap = await runPass(hShim, { base: 'main', out, pass: 'p1', planFlags: ['--depth-floor', 'full'] });
      expect(rNonCap).toContain('REVIEW_DIFF_TOO_LARGE');
      expect(rNonCap).not.toContain('AMBIGUOUS_REVIEW_START');
      expect(hShim.stops).toEqual([]);

      // Mismatched ledger path (and failing canonPath on non-existent/mismatched dir) fails closed in manifestOwned; symlinked ledger matches
      fs.writeFileSync(
        shimPath,
        '#!/usr/bin/env bash\n'
        + 'if [ "$1" = "pass" ]; then echo "PR_ROUND_CAP: branch=fix/(PR_HISTORY_PERSIST_FAILED) rounds=2/2 dirty=false (objective_cost_ceiling_reached)"; exit 3; fi\n'
        + 'exec ' + JSON.stringify(path.join(BIN, 'gstack-review-dispatch')) + ' "$@"\n',
        { mode: 0o755 },
      );
      const rBadLedger = await runPass(hShim, { base: 'main', out, ledger: path.join(dir, '.state/other/review-ledger.jsonl'), pass: 'p1', planFlags: ['--depth-floor', 'full'] });
      expect(rBadLedger).toContain('STOP: PR_ROUND_CAP:');
      expect(rBadLedger).toContain('zero prompts or subagents dispatched');
      expect(hShim.stops).toEqual([]);

      // PR_ROUND_CAP-prefixed hosted-history and persist failures at rounds>=cap preserve active subagents (transient), while authoritative cap+ambig stops them
      for (const [label, script, wantStop, expectStopped] of [
        ['cap+unavail', 'echo "PR_ROUND_CAP: branch=feat rounds=2/2 (PR_HISTORY_UNAVAILABLE: hosted PR history check failed: 503)"; exit 3', 'STOP: PR_ROUND_CAP: hosted PR history check failed', false],
        ['cap+persist', 'echo "PR_ROUND_CAP: branch=feat rounds=3/2 (discovered PR review history could not be persisted: EACCES)"; echo "gstack-review-dispatch pass: PR_HISTORY_PERSIST_FAILED (EACCES)" >&2; exit 3', 'STOP: PR_ROUND_CAP: discovered PR review history could not be persisted', false],
        ['cap+ambig', 'printf "PR_ROUND_CAP: branch=feat rounds=3/2 (objective_cost_ceiling_reached)\\nAMBIGUOUS_REVIEW_START: stray start\\nSTOP_RECORD: branch=feat rounds=3 cap=2 reason=PR_ROUND_CAP\\n"; exit 3', 'STOP: PR_ROUND_CAP: branch two-round review cap reached', true],
      ] as const) {
        const mfCap = JSON.parse(fs.readFileSync(mfPath7, 'utf8')) as { readers: Array<Record<string, unknown>> };
        const spCap = mfCap.readers.find(x => x.stage === 'specialists')!;
        spCap.state = 'created';
        spCap.path = '1';
        delete spCap.error;
        fs.writeFileSync(mfPath7, JSON.stringify(mfCap));
        fs.writeFileSync(
          shimPath,
          '#!/usr/bin/env bash\n'
          + 'if [ "$1" = "pass" ]; then ' + script + '; fi\n'
          + 'exec ' + JSON.stringify(path.join(BIN, 'gstack-review-dispatch')) + ' "$@"\n',
          { mode: 0o755 },
        );
        const hCap = host(dir, { ...env, PATH: shimDir + path.delimiter + env.PATH }, { hang: () => true });
        await hCap.tools.subagent.create({ tasks: [{ title: 'ship p1 specialist-batched', prompt: label }], start: { machine: 'shared' } });
        const rCapCase = await runPass(hCap, { base: 'main', out, pass: 'p1', planFlags: ['--depth-floor', 'full'] });
        expect(rCapCase, label).toContain(wantStop);
        const mfCapAfter = JSON.parse(fs.readFileSync(mfPath7, 'utf8')) as { readers: Array<{ stage: string; state: string }> };
        if (expectStopped) {
          expect(rCapCase, label).toContain('stopped active subagent(s) 1');
          expect(hCap.stops, label).toEqual(['1']);
          expect(mfCapAfter.readers.find(x => x.stage === 'specialists')!.state, label).toBe('failed');
        } else {
          expect(rCapCase, label).toContain('existing active subagent(s) 1 left running');
          expect(hCap.stops, label).toEqual([]);
          expect(mfCapAfter.readers.find(x => x.stage === 'specialists')!.state, label).toBe('created');
        }
      }
      // Restore specialist-batched state='created' for subsequent locked-ledger & symlink checks
      sp7.state = 'created';
      sp7.path = '1';
      fs.writeFileSync(mfPath7, JSON.stringify(mf7));

      // Unreadable ledger directory makes canonPath exit 1 (null) and fail closed in manifestOwned
      fs.writeFileSync(
        shimPath,
        '#!/usr/bin/env bash\n'
        + 'if [ "$1" = "pass" ]; then printf "PR_ROUND_CAP: branch=fix/reason=PR_HISTORY_PERSIST_FAILED rounds=2/2 dirty=false (objective_cost_ceiling_reached)\\nSTOP_RECORD: branch=fix/reason=PR_HISTORY_PERSIST_FAILED head=abc tree=def rounds=2 cap=2 reason=PR_ROUND_CAP\\n"; exit 3; fi\n'
        + 'exec ' + JSON.stringify(path.join(BIN, 'gstack-review-dispatch')) + ' "$@"\n',
        { mode: 0o755 },
      );
      if (process.platform !== 'win32' && (!process.getuid || process.getuid() !== 0)) {
        const locked = path.join(dir, '.state/locked-ledger');
        fs.mkdirSync(locked, { recursive: true });
        fs.chmodSync(locked, 0o000);
        try {
          const rLocked = await runPass(hShim, { base: 'main', out, ledger: path.join(locked, 'review-ledger.jsonl'), pass: 'p1', planFlags: ['--depth-floor', 'full'] });
          expect(rLocked).toContain('STOP: PR_ROUND_CAP:');
          expect(rLocked).toContain('zero prompts or subagents dispatched');
          expect(hShim.stops).toEqual([]);
        } finally {
          fs.chmodSync(locked, 0o755);
        }
      }

      // Symlinked ledger matches manifestOwned and branch containing reason=PR_HISTORY_PERSIST_FAILED still stops active subagent
      const mfSym = JSON.parse(fs.readFileSync(mfPath7, 'utf8')) as { readers: Array<Record<string, unknown>> };
      mfSym.readers.find(x => x.stage === 'specialists')!.state = 'created';
      mfSym.readers.find(x => x.stage === 'specialists')!.path = '1';
      mfSym.readers.find(x => x.stage === 'red-team')!.state = 'planned';
      fs.writeFileSync(mfPath7, JSON.stringify(mfSym));
      const symOut = path.join(dir, '.state/run/p1-link');
      fs.symlinkSync(out, symOut);
      await hShim.tools.subagent.create({ tasks: [{ title: 'ship p1 specialist-batched', prompt: 'running' }], start: { machine: 'shared' } });
      const rSymMatch = await runPass(hShim, { base: 'main', out, ledger: path.join(symOut, 'review-ledger.jsonl'), pass: 'p1', planFlags: ['--depth-floor', 'full'] });
      expect(rSymMatch).toContain('STOP: PR_ROUND_CAP:');
      expect(rSymMatch).toContain('stopped active subagent(s) 1');
      expect(hShim.stops).toEqual(['1']);
    }

    // 8. Partial subagent.stop failure marks stopped reader failed, preserves unstopped reader, and reports both in STOP
    {
      const { dir, env } = repo();
      const out = path.join(dir, '.state/run/p1');
      const h = host(dir, env, { hang: () => true });
      const r1 = await runPass(h, { base: 'main', out, pass: 'p1', budgetMs: 1, tickMs: 1, planFlags: ['--depth-floor', 'full'] });
      expect(r1).toContain('NEXT: poll');
      const mfPath = path.join(out, 'pass-manifest.json');
      const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as { readers: Array<Record<string, unknown>> };
      const rt = mf.readers.find(x => x.stage === 'red-team')!;
      rt.state = 'created';
      rt.path = '2';
      fs.writeFileSync(mfPath, JSON.stringify(mf));

      const shimDir = path.join(dir, '.state/shim-cap');
      fs.mkdirSync(shimDir, { recursive: true });
      fs.writeFileSync(
        path.join(shimDir, 'gstack-review-dispatch'),
        '#!/usr/bin/env bash\n'
        + 'if [ "$1" = "pass" ]; then echo "PR_ROUND_CAP: branch=feat rounds=2/2 (objective_cost_ceiling_reached)"; exit 3; fi\n'
        + 'exec ' + JSON.stringify(path.join(BIN, 'gstack-review-dispatch')) + ' "$@"\n',
        { mode: 0o755 },
      );
      const hPart = host(dir, { ...env, PATH: shimDir + path.delimiter + env.PATH });
      hPart.tools.subagent.stop = (async ({ paths }: { paths: string[] }) => ({
        results: paths.map(p => ({ path: p, ok: p === '1' })),
      })) as never;
      const rCap = await runPass(hPart, { base: 'main', out, pass: 'p1', planFlags: ['--depth-floor', 'full'] });
      expect(rCap).toContain('STOP:');
      expect(rCap).toContain('stopped active subagent(s) 1');
      expect(rCap).toContain('active subagent(s) 2 could not be stopped');
      const mfAfter = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as { readers: Array<Record<string, unknown>> };
      expect(mfAfter.readers.find(x => x.stage === 'specialists')!.state).toBe('failed');
      expect(mfAfter.readers.find(x => x.stage === 'red-team')!.state).toBe('created');
    }
  }, 300_000);

  test('reuses non-preexisting stopped/failed subagents on resume without duplicate create and marks reader failed when atomic sent fails', async () => {
    // 1. After a lost create whose subagent transitioned to stopped, resume finds the existing subagent instead of creating a duplicate
    {
      const { dir, env } = repo();
      const out = path.join(dir, '.state/run/p1-stopped');
      let lost = true;
      const h = host(dir, env, {
        createThrows: t => (t.endsWith('specialist-batched') && lost ? (lost = false, 'after') : undefined),
      });
      const input = { base: 'main', out, pass: 'reuse1', planFlags: ['--depth-floor', 'full'] };
      expect(await runPass(h, input)).toContain('STOP: pass program error: create result lost');
      expect(h.creates.filter(c => c.title === 'ship reuse1 specialist-batched')).toHaveLength(1);
      h.subs.get('1')!.status = 'stopped';
      const resumed = await runPass(h, input);
      expect(resumed).toContain('STOP:');
      expect(h.creates.filter(c => c.title === 'ship reuse1 specialist-batched')).toHaveLength(1);
    }

    // 2. When gstack-review-dispatch sent fails after subagent creation, pass-manifest marks the reader failed with 'sent failed'
    {
      const { dir, env } = repo();
      const out = path.join(dir, '.state/run/p1-sent-fail');
      const shimDir = path.join(dir, '.state/shim-sent-fail');
      fs.mkdirSync(shimDir, { recursive: true });
      fs.writeFileSync(
        path.join(shimDir, 'gstack-review-dispatch'),
        '#!/usr/bin/env bash\n'
        + 'if [ "$1" = "sent" ] && [ "$2" != "--preflight" ]; then echo "injected sent failure" >&2; exit 2; fi\n'
        + 'exec ' + JSON.stringify(path.join(BIN, 'gstack-review-dispatch')) + ' "$@"\n',
        { mode: 0o755 },
      );
      const h = host(dir, { ...env, PATH: shimDir + path.delimiter + env.PATH });
      const res = await runPass(h, { base: 'main', out, pass: 'sentfail1', planFlags: ['--depth-floor', 'full'] });
      expect(res).toContain('STOP:');
      expect(res).toContain('injected sent failure');
      const mf = JSON.parse(fs.readFileSync(path.join(out, 'pass-manifest.json'), 'utf8')) as Manifest;
      const sp = mf.readers.find(x => x.stage === 'specialists')!;
      expect(sp.state).toBe('failed');
      expect(sp.error).toBe('sent failed');
    }
  }, 180_000);
});
