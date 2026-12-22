/**
 * The Capy pass program's later steps: ids, budget notes, extras, repeat and scoped passes.
 * Split from test/review-pass.test.ts; shared fixtures live in test/helpers/review-pass-harness.ts.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { withWorkspace } from '../lib/review-brief';
import { PARENT_ONLY_QA, type Manifest } from '../lib/review-pass';
import { seedRecordedReview } from './helpers/recorded-review-fixture';
import { ROOT, repo, host, runPass, bin } from './helpers/review-pass-harness';

describe('Capy pass program (fake host, real bins)', () => {
  test('Step 11 notes its own growth from its first dispatch, not from the pass\'s starting reading', async () => {
    const { dir, env } = repo();
    const rec = path.join(dir, '.state/rec.md');
    fs.mkdirSync(path.dirname(rec), { recursive: true });
    expect(spawnSync('bash', ['-c', 'gstack-ship-budget start --record "$1" --mode observe --reading 1000 --credits 1', '_', rec], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 }).status).toBe(0);
    const h = host(dir, env, { pollsToFinish: 3 });
    const get = h.tools.thread.get;
    let last = 0;
    h.tools.thread.get = async () => { const r = await get(); last = r.cost.tokens; return r; };
    const out = path.join(dir, '.state/run/p1');
    const base = { base: 'main', out, pass: 'x17p1', planFlags: ['--depth-floor', 'full'], record: rec, jam: 'jam_test' };
    expect(await runPass(h, { ...base, step: '9' })).toContain('NEXT: judge (Phase 4)');
    const models = { 'outside-voice': { model_id: 'openai/gpt-6.1-sol' } };
    const res = await runPass(h, { ...base, step: '11', stage: 'voices', models });
    const m = JSON.parse(fs.readFileSync(path.join(out, 'pass-manifest.json'), 'utf8'));
    expect(m.before_voices.tokens).toBeGreaterThan(m.before.tokens);
    const note = res.split('\n').find(l => l.startsWith('NOTE: '))!;
    expect(Number(note.match(/readers_tokens=(\d+)/)![1])).toBe(last - m.before_voices.tokens);
  }, 240_000);

  test('effort=medium readers run the lane model at medium reasoning; without laneModel or models the pass stops before creating any', async () => {
    const { dir, env } = repo();
    const h = host(dir, env);
    const base = { base: 'main', out: path.join(dir, '.state/run/p1'), pass: 'x11p1', planFlags: ['--depth-floor', 'full'] };
    expect(bin(dir, env, ['pass', '--base', 'main', '--out', base.out, '--pass', 'x11p1', '--', '--depth-floor', 'full']).status).toBe(0);
    const mf = path.join(base.out, 'pass-manifest.json');
    const planned = JSON.parse(fs.readFileSync(mf, 'utf8')) as Manifest;
    planned.readers.find(r => r.role === 'red-team')!.effort = 'medium';
    fs.writeFileSync(mf, JSON.stringify(planned));
    expect(await runPass(h, { ...base, laneModel: undefined })).toMatch(/STOP: red-team runs at effort=medium, which needs input.laneModel/);
    expect(h.creates).toHaveLength(0);
    expect(await runPass(h, base)).toContain('NEXT: judge (Phase 4)');
    expect(h.creates.map(c => [c.title, c.model])).toEqual([['ship x11p1 red-team', { model_id: 'anthropic/claude-opus-5-5', reasoning_mode: 'medium' }]]);
  }, 180_000);

  // Value: protects=once Phase 2 starts the run's parts, the pass program carries the next phase's section parts in the room its own return leaves, so Phase 4 needs no read call of its own, and it never adds them to a run that did not start them; fails_when=the pass returns parts without a started run, overruns 32 KB, puts them after its NEXT line, or repeats a part a poll return already carried;
  //   why_new=GSTA-167 calls plan C5 in code; seam=none; no_claim=how much room real reader outputs leave
  test('a started run gets the next parts inside each poll and the finished pass, once each and before NEXT', async () => {
    const { dir, env } = repo();
    const out = path.join(dir, '.state/run/p1');
    const h = host(dir, env, { pollsToFinish: 30 });
    const input = { base: 'main', out, pass: 'x12p1', planFlags: ['--depth-floor', 'full'] };
    expect(await runPass(h, input)).not.toContain('PART: ');
    fs.mkdirSync(path.join(dir, '.state/run/parts'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.state/run/parts/state.json'), JSON.stringify({ returned: ['review-9', 'review-9.1', 'review-red-team', 'review-9.2.1'] }));
    const ids: string[] = [];
    let res = '';
    for (let i = 0; i < 8 && !res.includes('NEXT: judge'); i++) {
      res = await runPass(h, input);
      expect(res.length).toBeLessThanOrEqual(32000);
      const got = [...res.matchAll(/^PART: (\S+) /gm)].map(m => m[1]!);
      if (got.length) expect(res.lastIndexOf('PART_END: ')).toBeLessThan(res.lastIndexOf('\nNEXT: '));
      ids.push(...got);
    }
    expect(res).toContain('NEXT: judge (Phase 4)');
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids[0]).toBe('plan-8.1-8.2');
  }, 240_000);

  // Value: protects=the loader's input is filled as SKILL.md reads it: extras as JSON, the checkout named by cwd, and a reader whose summary lands a tick after its done status is collected, not stopped; fails_when=extras must be a file path (replay C2-34: BRIEF_RENDER_FAILED [object Object]), the bins run in the jam's directory instead of the checkout (C2-34: a wrapper launch file), or a done reader without its summary yet stops the pass (C2-34: "finished with no output", one extra call);
  //   why_new=replay C2-34 (GSTA-193) on PR 2; seam=none; no_claim=the host's status timing beyond one late summary
  test('extras as JSON, the checkout as cwd, and a late summary all run through without a STOP', async () => {
    const { dir, env } = repo();
    const out = path.join(dir, '.state/run/p1');
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'plan.prompt.md'), 'Plan completion brief');
    const h = host(dir, env, { lateSummary: true });
    const res = await runPass(h, { base: 'main', out, pass: 'x13p1', cwd: dir, planFlags: ['--depth-floor', 'full'],
      extras: [{ name: 'plan', prompt_file: path.join(out, 'plan.prompt.md'), model: { model_id: 'anthropic/claude-haiku-5-5', reasoning_mode: 'low' } }] });
    expect(res).not.toContain('STOP:');
    expect(res).toContain('NEXT: judge (Phase 4)');
    expect(h.creates.find(c => c.title === 'ship x13p1 audit/plan')!.prompt).toBe(withWorkspace('Plan completion brief', fs.realpathSync(dir)));
  }, 180_000);

  // Value: protects=Step 9.2.1's probes stay the parent's, as its section says, so QA coverage is never a subagent's refusal; fails_when=the
  //   pass program dispatches a QA extra (C4-36, C5-36: the QA reader refused both passes, "parent-only", and the parent ran the probes after it);
  //   why_new=extras took any prompt (GST-450); seam=the pass program; no_claim=the parent's probes themselves (DRIVER Phase 4)
  test('a QA extra, by name or by its section\'s parent-only brief, stops the pass before any reader is created', async () => {
    const section = fs.readFileSync(path.join(ROOT, 'ship/sections/review-army.md'), 'utf8');
    expect(section).toContain(PARENT_ONLY_QA);
    const brief = section.slice(section.indexOf('### Step 9.2.1'), section.indexOf('### Step 9.3'));
    for (const [name, text] of [['qa', 'QA brief'], ['exploratory', brief]] as const) {
      const { dir, env } = repo();
      const out = path.join(dir, '.state/run/p1');
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, name + '.prompt.md'), text);
      const h = host(dir, env);
      const res = await runPass(h, { base: 'main', out, pass: 'x14p1', planFlags: ['--depth-floor', 'full'],
        extras: [{ name, prompt_file: path.join(out, name + '.prompt.md'), model: { model_id: 'anthropic/claude-haiku-5-5', reasoning_mode: 'low' } }] });
      expect([name, res.includes('STOP:'), res.includes("Step 9.2.1 is the parent's report-only discovery"), h.creates.length]).toEqual([name, true, true, 0]);
    }
  }, 240_000);



  test('Step 11 records one start per row it logs, even when two rows share a skill (adversarial-review twice)', async () => {
    const { dir, env } = repo();
    const out = path.join(dir, '.state/run/p1');
    const h = host(dir, env);
    const base = { base: 'main', out, pass: 'x20p1', planFlags: ['--depth-floor', 'full'] };
    expect(await runPass(h, base)).toContain('NEXT: judge (Phase 4)');
    const models = { 'outside-voice': { model_id: 'openai/gpt-6.1-sol' } };
    const res = await runPass(h, { ...base, stage: 'voices', models, logStart: ['adversarial-review', 'adversarial-review'] });
    const starts = res.split('\n').filter(l => l.startsWith('REVIEW_LOG_START: adversarial-review'));
    expect(starts.length).toBe(2);
    expect(new Set(starts.map(l => l.split('token=')[1])).size).toBe(2);
    const m = JSON.parse(fs.readFileSync(path.join(out, 'pass-manifest.json'), 'utf8'));
    expect(Object.keys(m.log_starts).sort()).toEqual(['voices:adversarial-review', 'voices:adversarial-review#2']);
    const again = await runPass(h, { ...base, stage: 'voices', models, logStart: ['adversarial-review', 'adversarial-review'] });
    expect(again).not.toContain('REVIEW_LOG_START:');
  }, 240_000);

  // Value: protects=a stop on a second-model blocker binds: Step 11 with no logStart starts one adversarial-review token for
  //   the second-model reader's row, so it is never logged unbound; fails_when=the default starts no token, the second-model row logs
  //   uncaptured and gstack-ship-receipt stop refuses
  //   STOP_UNBOUND (CAPY-1 on yc-software/qm#3973, GSKI-1 on gskills#45 and #46); seam=the pass program's voices start
  test('Step 11 with no logStart starts one token for the voice row it logs, so a second-model blocker can bind its stop', async () => {
    const { dir, env } = repo();
    const out = path.join(dir, '.state/run/p1');
    const h = host(dir, env);
    const base = { base: 'main', out, pass: 'x22p1', planFlags: ['--depth-floor', 'full'] };
    expect(await runPass(h, base)).toContain('NEXT: judge (Phase 4)');
    const models = { 'outside-voice': { model_id: 'openai/gpt-6.1-sol' } };
    const res = await runPass(h, { ...base, stage: 'voices', models });
    const starts = res.split('\n').filter(l => l.startsWith('REVIEW_LOG_START: adversarial-review'));
    expect(starts.length).toBe(1);
    const m = JSON.parse(fs.readFileSync(path.join(out, 'pass-manifest.json'), 'utf8'));
    expect(Object.keys(m.log_starts).sort()).toEqual(['voices:adversarial-review']);
  }, 240_000);

  test('a repeat pass reads the range: diffBase reaches the Red Team, byte for byte the render CLI at that base', async () => {
    const { dir, env } = repo();
    const sh = (c: string) => spawnSync('bash', ['-c', c], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
    const rangeBase = sh('git rev-parse HEAD').stdout.trim();
    seedRecordedReview({ work: dir, env, root: path.join(dir, '.state') });
    expect(sh('echo "export const fix = 1;" >> src/a.ts && git commit -qam fix').status).toBe(0);
    const out = path.join(dir, '.state/run/p2');
    const h = host(dir, env);
    expect(await runPass(h, { base: 'main', out, pass: 'x21p2', diffBase: rangeBase, planFlags: ['--depth-floor', 'full'] })).toContain('NEXT: judge (Phase 4)');
    const m = JSON.parse(fs.readFileSync(path.join(out, 'pass-manifest.json'), 'utf8'));
    expect(m.diff_base).toBe(rangeBase);
    const findings = path.join(dir, '.state/findings.jsonl');
    fs.writeFileSync(findings, '');
    const cli = bin(dir, env, ['render', '--role', 'red-team', '--findings-file', findings, '--out', path.join(dir, '.state/cli'), '--diff-base', rangeBase, '--stack', m.stack, '--test-fw', m.test_fw]);
    expect(cli.status, cli.stderr).toBe(0);
    expect(h.creates.find(c => c.title === 'ship x21p2 red-team')!.prompt).toBe(fs.readFileSync(path.join(dir, '.state/cli/red-team.prompt.md'), 'utf8'));
    expect(h.creates.find(c => c.title === 'ship x21p2 red-team')!.prompt).toContain('DIFF_BASE=' + rangeBase);
  }, 240_000);


  // Value: protects=the Capy pass program runs the full round 2 that replaced the scoped pass with no fix-check files, plans no fix-check and dispatches the Red Team in the manifest (GST-3562 part 3); fails_when=the program stops the round for missing files, plans a fix-check, or leaves the Red Team out;
  //   why_new=#3670 Step 11 (adversarial 1, red team 1), re-scoped to GST-3562 part 3's full round 2; seam=none; no_claim=what the readers find
  test('a full round 2 on a small fix range runs without fixCheck files, plans no fix-check and dispatches the Red Team (GST-3562 part 3)', async () => {
    const { dir, env } = repo();
    const sh = (c: string) => spawnSync('bash', ['-c', c], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
    const rangeBase = sh('git rev-parse HEAD').stdout.trim();
    expect(sh('echo "export const fix = 1;" >> src/a.ts && git commit -qam fix').status).toBe(0);
    const planFlags = ['--pass', '1', '--last', 'full', '--fixed-blocking', '--depth-floor', 'standard', '--pass1-depth', 'standard', '--range-base', rangeBase];
    const h = host(dir, env);
    const res = await runPass(h, { base: 'main', out: path.join(dir, '.state/run/s1'), pass: 'x22s1', diffBase: rangeBase, planFlags });
    expect(res).toContain('next=full');
    expect(res).not.toContain('STOP:');
    expect(res).not.toContain('FIX_CHECK:');
    expect(h.creates.map(c => c.title)).not.toContain('ship x22s1 fix-check');
    expect(h.creates.map(c => c.title)).toContain('ship x22s1 red-team');
    const m = JSON.parse(fs.readFileSync(path.join(dir, '.state/run/s1/pass-manifest.json'), 'utf8')) as { readers: { role?: string }[] };
    expect(m.readers.some(r => r.role === 'red-team')).toBe(true);
    expect(m.readers.some(r => r.role === 'fix-check')).toBe(false);
  }, 240_000);

  // Value: protects=a full round 2 run through the Capy program as the driver says (--diff-base RANGE_BASE) gives the Red Team the fix range, and an outside voice that has not run yet the merge base, so it reads the whole PR; once Step 11 ran (--adversarial-ran) no voice reads again;
  //   fails_when=a pending outside voice reads only the fix range, or a voice that already ran is dispatched again; why_new=GST-3562 part 3 round-1 second-model review (first-time Step 11 voices read only the fix range); seam=none; no_claim=what the readers find
  test('a full round 2 run as the driver says reads the fix range, except a pending outside voice, which reads the merge base', async () => {
    const { dir, env } = repo();
    const sh = (c: string) => spawnSync('bash', ['-c', c], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
    const mergeBase = sh('git merge-base main HEAD').stdout.trim();
    const rangeBase = sh('git rev-parse HEAD').stdout.trim();
    seedRecordedReview({ work: dir, env, root: path.join(dir, '.state') });
    expect(sh('echo "export const fix = 2;" >> src/a.ts && git commit -qam fix').status).toBe(0);
    type M = { diff_base: string; readers: { role?: string; stage: string; diff_base?: string }[] };
    const at = (m: M, r: { diff_base?: string }) => r.diff_base ?? m.diff_base;
    const planFlags = ['--pass', '1', '--last', 'full', '--fixed-blocking', '--pass1-depth', 'standard', '--range-base', rangeBase];
    for (const [pass, flags, voiceBases] of [['x22s2', planFlags, [mergeBase]], ['x22s3', [...planFlags, '--adversarial-ran'], []]] as const) {
      if (!voiceBases.length) seedRecordedReview({ work: dir, env, root: path.join(dir, '.state'), tree: sh(`git rev-parse ${rangeBase}^{tree}`).stdout.trim(), voices: true, row: { skill: 'adversarial-review', source: 'codex', outside_provider: 'codex', outside_status: 'completed' } });
      const out = path.join(dir, '.state/run', pass);
      const res = await runPass(host(dir, env), { base: 'main', out, pass, diffBase: rangeBase, planFlags: [...flags] as string[] });
      expect(res).toContain('next=full');
      const m = JSON.parse(fs.readFileSync(path.join(out, 'pass-manifest.json'), 'utf8')) as M;
      expect(m.diff_base).toBe(rangeBase);
      expect(at(m, m.readers.find(r => r.role === 'red-team')!)).toBe(rangeBase);
      const voices = m.readers.filter(r => r.role === 'outside-voice');
      expect(voices.map(v => at(m, v))).toEqual([...voiceBases]);
    }
  }, 240_000);

  // Value: protects=the program's final NEXT line survives a return that its reader outputs push to the 32 KB cap, and a pass whose out is not <run dir>/<pass dir> says it skipped the parts; fails_when=finish() cuts the tail line, the room ignores the parts trailer, or parts are skipped without a line;
  //   why_new=#3670 Step 11 (outside voice 2, adversarial 2 and 6); seam=none; no_claim=what the parent does with a capped return
  test('a near-cap return still ends with its NEXT line, and an odd out prints PARTS: skipped', async () => {
    const { dir, env } = repo();
    const out = path.join(dir, '.state/run/p1');
    fs.mkdirSync(path.join(dir, '.state/run/parts'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.state/run/parts/state.json'), JSON.stringify({ returned: [] }));
    const big = host(dir, env, { output: () => 'x'.repeat(15_900) + '\nNO FINDINGS' });
    const res = await runPass(big, { base: 'main', out, pass: 'x23p1', planFlags: ['--depth-floor', 'full'] });
    expect(res.length).toBeLessThanOrEqual(32000);
    expect(res.trimEnd().split('\n').at(-1)).toBe('NEXT: judge (Phase 4)');
    const odd = await runPass(host(dir, env), { base: 'main', out: path.join(dir, '.state/run/deep/p1'), pass: 'x23p2', planFlags: ['--depth-floor', 'full'] });
    expect(odd).toMatch(/^PARTS: skipped \(/m);
    expect(odd.trimEnd().split('\n').at(-1)).toBe('NEXT: judge (Phase 4)');
  }, 240_000);

  test('a plan with no reviewer pass dispatches nothing and passes NEXT through', async () => {
    const { dir, env } = repo();
    const h = host(dir, env);
    const res = await runPass(h, { base: 'main', out: path.join(dir, '.state/run/p2'), pass: 'x9p2', planFlags: ['--pass', '1', '--last', 'full'] });
    expect(res).toContain('PASS: none next=');
    expect(h.creates).toHaveLength(0);
  }, 120_000);
});
