/**
 * The eval-loop checks behind /eval-plan (docs/TESTING_INTERNALS.md#eval-loop-checks):
 * optional uncounted pilot, a judge read per arm at a stated effort, a cost line,
 * optional early stopping, "smaller" scored with tests,
 * an answers check on the task machine, and a quick look that publishes no number.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { checkPrereg, preregTemplate, quickLookTemplate } from '../lib/eval-plan';
import { checkJudgeLabels, GRADER_CHECK_SINCE, LOOP_CHECKS_SINCE, STAGE0_CHECKS_SINCE } from '../lib/eval-plan-checks';
import { checkResults } from '../lib/eval-plan-report';

const PILOT: Record<string, string> = { share: '10%', counted: 'no', ran: "the skill's tool calls appear in each arm's transcripts", judge: "labels checked on each arm's pilot outputs", supply: 'three development rows per arm at the planned rate', units: 'bug fix, refactor and docs tasks, one each', seed: '7, independent of the number of workers' };
const COST: Record<string, string> = { paid: '$200', meter: '$40', ledger: 'the private spend ledger' };
const INTERIM: Record<string, string> = { at: '50%', looks: '1', bounds: "O'Brien-Fleming, |z| >= 2.80 at the look, 1.98 at the end", futility: 'stop when the paired difference is below zero at the look' };
const kv = (o: Record<string, string>) => Object.entries(o).map(([k, v]) => `${k}: ${v}`).join('\n');
const without = (o: Record<string, string>, k: string) => Object.fromEntries(Object.entries(o).filter(([key]) => key !== k));
/** A freeze date before the R78 amendment's 100-label bar (2026-11-22), so these fixtures keep testing the 40-label rules they were written for. */
const JUDGE_40_FROZEN = '2026-11-21';
const plan = (o: { pilot?: Record<string, string>; cost?: Record<string, string>; interim?: Record<string, string> | null; scoring?: string; arms?: string; bars?: string; heldOut?: string; frozen?: string } = {}) => [
  `frozen: ${o.frozen ?? JUDGE_40_FROZEN}\n`,
  `## Bars\n${o.bars ?? '- pass rate, higher is better'}\n`,
  '## Decisions\nif the skill arm passes more items: keep the skill\nif there is no difference: cut the skill\n',
  `## Arms\n${o.arms ?? '- claude-opus-5-5 the skill installed\n- claude-opus-5-5#plain no skill'}\n`,
  '## Comparison\nstack: none\nwhy: prompts compared, not skill stacks\n',
  `## Scoring\n${o.scoring ?? 'judge: gpt-6.2-astra\nlabels: 40\nagreement: 0.6\nper-arm: yes\neffort: high\npaired: yes\ninterval: 95%\nmdd: 3 of 20 items'}\n`,
  `## Pilot\n${kv(o.pilot ?? PILOT)}\n`,
  `## Cost\n${kv(o.cost ?? COST)}\n`,
  o.interim === null || o.interim === undefined ? '' : `## Interim look\n${kv(o.interim)}\n`,
  '## Decoys\n- filled in\n', '## Stop rules\n- filled in\n',
  `## Held-out exposure\n- none touched\n${o.heldOut ?? 'answers: other git refs and build caches checked on each task machine'}\n`,
].join('\n');
const BIN = path.resolve(import.meta.dir, '..', 'bin', 'gstack-eval-plan');
const dirs: string[] = [];
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });
const messages = (text: string) => checkPrereg(text).loop.errors.map(e => `${e.section}: ${e.message.split(' ')[0]}`);

describe('## Pilot (R111, G12)', () => {
  test('publication without a pilot or interim look still checks the grader and the budget', () => {
    const ready = plan({
      frozen: '2026-12-09', scoring: 'judge: none\npaired: yes\ninterval: 95%\nmdd: 3',
      cost: { ...COST, paid: '$1,200' }, heldOut: 'answers: git refs checked\ngrader: none, scorer runs no git',
    }).replace(/## Pilot[\s\S]*?(?=## Cost)/, '');
    const result = checkResults(ready, 'Rule-scored results\n');
    expect(result.issues.map(i => i.code)).toEqual(['EVAL_SELFTEST_FAILED']);
    const withGrader = ready + '\n## Stage 0\nselftest: grader.json\n';
    expect(checkPrereg(withGrader)).toMatchObject({ ok: true, loop: { paid: 1200, errors: [] } });
    expect(checkPrereg(withGrader.replace('$1,200', '$1k')).ok).toBe(false);
  });

  test('a complete pilot passes', () => {
    expect(checkPrereg(plan())).toMatchObject({ ok: true, missing: [], empty: [] });
  });

  test('only counting pilot rows in the result is refused, not the pilot size or missing logistics', () => {
    expect(messages(plan({ pilot: { ...PILOT, share: '15%' } }))).toEqual([]);
    expect(messages(plan({ pilot: { ...PILOT, counted: 'yes' } }))).toEqual(['Pilot: counted:']);
    for (const k of ['ran', 'supply', 'units', 'seed', 'judge']) expect(messages(plan({ pilot: without(PILOT, k) }))).toEqual([]);
    expect(checkPrereg(plan({ pilot: without(PILOT, 'judge'), scoring: 'judge: none\npaired: yes\ninterval: 95%\nmdd: 3' })).ok).toBe(true);
  });

  test('Pilot is optional; Cost is required', () => {
    expect(checkPrereg(plan().replace(/## Pilot[\s\S]*?(?=## Cost)/, '')).missing).toEqual([]);
    expect(checkPrereg(plan().replace(/## Cost[\s\S]*?(?=## Decoys)/, '')).missing).toEqual(['Cost']);
  });
});

describe('## Scoring per arm and effort (R78, G14)', () => {
  test('a model judge needs per-arm: yes and an effort; judge: none needs neither', () => {
    expect(messages(plan({ scoring: 'judge: gpt-6-astra\nlabels: 40\nagreement: 0.6\neffort: high\npaired: yes\ninterval: 95%\nmdd: 3' }))).toEqual(['Scoring: per-arm:']);
    expect(messages(plan({ scoring: 'judge: gpt-6-astra\nlabels: 40\nagreement: 0.6\nper-arm: yes\npaired: yes\ninterval: 95%\nmdd: 3' }))).toEqual(['Scoring: effort:']);
  });

  test('with per-arm: yes, every label row names its arm and each arm meets the bar', () => {
    const scoring = { judge: 'gpt-6.2-astra', labels: 40, agreement: 0.6, errors: [], per_arm: true, min_labels: 40 };
    const row = (i: number, arm: string | null, flip: boolean) => JSON.stringify({ id: `i${i}`, ...(arm ? { arm } : {}), human: i % 2 ? 'pass' : 'fail', judge: (i % 2 ? 'pass' : 'fail') === 'pass' !== flip ? 'pass' : 'fail' });
    const rows = (arm: (i: number) => string | null, flip: (i: number) => boolean) => Array.from({ length: 40 }, (_, i) => row(i, arm(i), flip(i))).join('\n');
    const good = checkJudgeLabels(scoring, rows(i => (i < 20 ? 'a' : 'b'), i => i === 0)); // pregate-literal: PANEL_MAX_CANT_TELL_PCT=20 half of 40 label rows per arm, not the panel cap
    expect(good).toMatchObject({ ok: true });
    expect(good.arms.map(a => a.arm)).toEqual(['a', 'b']);
    expect(checkJudgeLabels(scoring, rows(i => (i < 20 ? 'a' : null), () => false)).problems).toEqual(['per-arm: yes needs an "arm" on every label row; 20 have none']); // pregate-literal: PANEL_MAX_CANT_TELL_PCT=20 half of 40 label rows per arm, not the panel cap
    const pooledOk = checkJudgeLabels(scoring, rows(i => (i < 10 ? 'a' : 'b'), i => i < 4));
    expect(pooledOk.kappa).toBeGreaterThanOrEqual(0.6);
    expect(pooledOk.problems.map(p => p.split(':')[0])).toEqual(['arm a']);
    expect(checkJudgeLabels(scoring, rows(() => 'a', () => false), ['a', 'b']).problems).toEqual(['per-arm: yes needs labels from every arm in ## Arms; no rows for b']);
    expect(checkJudgeLabels(scoring, rows(i => (i < 20 ? 'a' : 'typo'), () => false), ['a', 'b']).problems).toEqual(['per-arm: yes needs labels from every arm in ## Arms; no rows for b', 'label rows name arms that are not in ## Arms: typo']); // pregate-literal: PANEL_MAX_CANT_TELL_PCT=20 half of 40 label rows per arm, not the panel cap
    expect(checkJudgeLabels({ ...scoring, per_arm: false }, rows(i => (i < 10 ? 'a' : 'b'), i => i < 4), ['a', 'b'])).toMatchObject({ ok: true });
  });
});

describe('## Cost and ## Interim look (R113)', () => {
  test('a cost line needs paid dollars, a meter and a ledger', () => {
    for (const k of ['paid', 'meter', 'ledger']) expect(messages(plan({ cost: without(COST, k) }))).toEqual([`Cost: ${k}:`]);
  });

  test('no halfway look is mandatory; a declared one must name valid stopping bounds', () => {
    expect(checkPrereg(plan({ cost: { ...COST, paid: '$500' } })).ok).toBe(true);
    const big = { ...COST, paid: '$1,200' };
    expect(messages(plan({ cost: big }))).toEqual([]);
    for (const paid of ['$2k', '$1e3', '6 arms x $100', '$150USD', '$500-$900']) expect(messages(plan({ cost: { ...COST, paid } }))).toEqual(['Cost: paid:']);
    expect(checkPrereg(plan({ cost: { ...COST, paid: '1200.50' } })).loop.paid).toBe(1200.5);
    expect(checkPrereg(plan({ cost: big, interim: INTERIM }))).toMatchObject({ ok: true, loop: { paid: 1200 } });
    expect(messages(plan({ cost: big, interim: { ...INTERIM, at: '30%' } }))).toEqual(['Interim look: at:']);
    expect(messages(plan({ cost: big, interim: { ...INTERIM, looks: '3' } }))).toEqual(['Interim look: looks:']);
    expect(messages(plan({ cost: big, interim: { ...INTERIM, bounds: 'Pocock' } }))).toEqual(['Interim look: bounds:']);
    expect(messages(plan({ cost: big, interim: without(INTERIM, 'futility') }))).toEqual(['Interim look: futility:']);
  });
});

describe('smaller is scored with tests (G11) and no answers on the machine (G13)', () => {
  test('an arm that asks for less code needs a regression-test bar', () => {
    const arms = '- claude-opus-5-5#smaller "make the smaller change"\n- claude-opus-5-5#plain no instruction';
    expect(messages(plan({ arms }))).toEqual(['Bars: an']);
    expect(checkPrereg(plan({ arms, bars: '- pass rate, higher is better\n- regression test added, co-primary, higher is better' })).ok).toBe(true);
  });

  test(`from ${GRADER_CHECK_SINCE}, held-out exposure says how a grader running git treats the agent's repo, or none`, () => {
    const hostile = 'answers: other git refs checked on each task machine\ngrader: a sanitized copy of .git with no config, hooks or attributes';
    const scoring = 'judge: gpt-6.2-astra\nlabels: 100\nagreement: 0.6\nper-arm: yes\neffort: high\npaired: yes\ninterval: 95%\nmdd: 3 of 20 items';
    expect(messages(plan({ frozen: GRADER_CHECK_SINCE }))).toEqual(['Held-out exposure: grader:']);
    expect(messages(plan({ frozen: GRADER_CHECK_SINCE, heldOut: 'answers: other git refs checked\ngrader: tbd' }))).toEqual(['Held-out exposure: grader:']);
    expect(checkPrereg(plan({ frozen: GRADER_CHECK_SINCE, scoring, heldOut: hostile })).ok).toBe(true);
    expect(checkPrereg(plan({ frozen: GRADER_CHECK_SINCE, scoring, heldOut: 'answers: other git refs checked\n- grader: none, the scorer runs no git' })).ok).toBe(true);
    expect(checkPrereg(plan({ frozen: '2026-11-22', scoring })).ok).toBe(true);
  });

  test('held-out exposure says how each task machine was checked for answers', () => {
    expect(messages(plan({ heldOut: '' }))).toEqual(['Held-out exposure: answers:']);
    expect(messages(plan({ heldOut: 'Answers on the task machine: tbd' }))).toEqual(['Held-out exposure: answers:']);
    expect(checkPrereg(plan({ heldOut: 'Answers on the task machine: git refs and caches checked' })).ok).toBe(true);
  });
});

describe('grandfathering by freeze date', () => {
  test(`a plan frozen before ${LOOP_CHECKS_SINCE} keeps its rules; one frozen on it does not`, () => {
    const old = plan({ frozen: '2026-11-20', pilot: {}, cost: {}, heldOut: '' }).replace(/## Pilot\n\n/, '').replace(/## Cost\n\n/, ''); // pregate-literal: PANEL_MAX_CANT_TELL_PCT=20 day of month in freeze date, not the panel cap
    expect(checkPrereg(old)).toMatchObject({ ok: true, loop_grandfathered: true, grandfathered: false });
    expect(checkPrereg(old.replace('frozen: 2026-11-20', `frozen: ${LOOP_CHECKS_SINCE}`))).toMatchObject({ ok: false, loop_grandfathered: false, missing: ['Cost'] }); // pregate-literal: PANEL_MAX_CANT_TELL_PCT=20 day of month in freeze date, not the panel cap
  });
});

describe('quick look (R112)', () => {
  const quick = (cap = '$100', drop = '') => quickLookTemplate('q').replace('cap: $100', `cap: ${cap}`).split('\n').filter(l => !drop || !l.startsWith(drop)).join('\n').replace(/<[^!][^>]*>/g, 'filled');
  test('three lines and a cap of $100 or less pass, with no counted-run sections', () => {
    expect(checkPrereg(quick())).toMatchObject({ ok: true, quick: { cap: 100, errors: [] } });
  });

  test('a cap above $100 or a missing line fails', () => {
    expect(checkPrereg(quick('$150')).quick!.errors[0]).toContain('at most $100');
    expect(checkPrereg(quick('$100k')).quick!.errors[0]).toContain('at most $100');
    expect(checkPrereg(quickLookTemplate('q')).quick!.errors.map(e => e.split(':')[0])).toEqual(['no question', 'no decision', 'no stop', 'no proceed', 'no revise', 'no kill']);
    for (const k of ['question', 'decision', 'stop']) expect(checkPrereg(quick('$100', k)).quick!.errors).toEqual([`no ${k}: line (a quick look is three lines: question, decision, stop rule)`]);
  });

  test('results --check refuses a quick look: it publishes no number', () => {
    const r = checkResults(quick(), '| arm | pass rate |\n|---|---|\n| claude-opus-5-5 | 7/10 |\n');
    expect(r.issues.map(i => i.code)).toEqual(['EVAL_QUICK_LOOK_NO_NUMBER']);
    expect(r.warnings.map(i => i.code)).toEqual(['EVAL_AA_FAILED', 'EVAL_STAGE0_UNPROVEN']);
  });
});

describe('quick-look exits and loops', () => {
  const quick = (extra = '', drop = '') => quickLookTemplate('q').split('\n').filter(l => !drop || !l.startsWith(drop)).join('\n').replace(/<[^!][^>]*>/g, 'filled') + extra;
  const stage0 = (baseline: number) => () => JSON.stringify({ spent_usd: 12, activation_pct: 80, baseline_pct: baseline, tasks: 10 });

  test('the template names what PROCEED, REVISE and KILL each do, and each is required', () => {
    expect(quickLookTemplate('q')).toMatch(/^proceed: .*\nrevise: .*\nkill: .*$/m);
    expect(checkPrereg(quick()).ok).toBe(true);
    for (const k of ['proceed', 'revise', 'kill']) expect(checkPrereg(quick('', k)).quick!.errors).toEqual([`no ${k}: line (what a ${k.toUpperCase()} verdict does, written before the look starts)`]);
  });

  test('a verdict is PROCEED, REVISE or KILL', () => {
    expect(checkPrereg(quick('\nverdict: KILL\n')).ok).toBe(true);
    expect(checkPrereg(quick('\nverdict: proceed\n')).ok).toBe(true);
    expect(checkPrereg(quick('\nverdict: maybe later\n')).quick!.errors).toEqual(['verdict: is one of PROCEED, REVISE, KILL']);
    expect(checkPrereg(quick('\nverdict: TBD\n')).quick!.errors).toEqual(['verdict: is one of PROCEED, REVISE, KILL']);
  });

  test(`a quick look frozen before ${STAGE0_CHECKS_SINCE} needs no exits`, () => {
    const old = 'kind: quick look\nfrozen: 2026-12-01\nquestion: does this edit help\ndecision: open a counted run if it does\nstop: the cap\ncap: $60\n';
    expect(checkPrereg(old).ok).toBe(true);
    expect(checkPrereg(old.replace('2026-12-01', STAGE0_CHECKS_SINCE)).quick!.errors.length).toBe(3);
  });

  test('a loop quick look draws its tasks from a Stage-0 file with headroom', () => {
    expect(checkPrereg(quick('\nloop: yes\n')).quick!.errors[0]).toMatch(/^tasks-from: /);
    expect(checkPrereg(quick('\nloop: yes\ntasks-from: s0.json\n')).ok).toBe(true);
    expect(checkPrereg(quick('\nloop: yes\ntasks-from: s0.json\n'), stage0(40)).ok).toBe(true);
    expect(checkPrereg(quick('\nloop: yes\ntasks-from: s0.json\n'), stage0(75)).quick!.errors).toEqual(['tasks-from: s0.json has a baseline of 75%, not below 75%; iterate only on tasks with room to improve']);
    expect(checkPrereg(quick('\nloop: yes\ntasks-from: s0.json\n'), () => null).quick!.errors).toEqual(['tasks-from: s0.json is not a readable file']);
    expect(checkPrereg(quick('\nloop: yes\ntasks-from: s0.json\n'), () => JSON.stringify({ spent_usd: 500, activation_pct: 80, baseline_pct: 25, tasks: 10 })).quick!.errors[0]).toMatch(/^tasks-from: s0.json spent \$500, more than this quick look's cap of \$/);
    expect(checkPrereg(quick('\nloop: yes\ntasks-from: s0.json\n'), () => '{"baseline_pct": 10}').quick!.errors[0]).toContain('is not JSON with numeric spent_usd, activation_pct, baseline_pct, tasks');
  });
});

describe('Stage 0 smoke evidence', () => {
  const smokeWarnings = (text: string) => {
    const result = checkPrereg(text);
    expect(result.ok).toBe(true);
    return result.loop.warnings.map(w => `${w.section}: ${w.message.split(' ')[0]}`);
  };
  const SCORING100 = 'judge: gpt-6.2-astra\nlabels: 100\nagreement: 0.6\nper-arm: yes\neffort: high\npaired: yes\ninterval: 95%\nmdd: 3 of 20 items';
  const HOSTILE = 'answers: other git refs checked on each task machine\ngrader: none, the scorer runs no git';
  const STAGE0: Record<string, string> = { spent: '$18', activation: '70%', baseline: '40%', tasks: '12', run: 'stage0.json' };
  const RUN = { spent_usd: 18, activation_pct: 70, baseline_pct: 40, tasks: 12 };
  const big = (o: { frozen?: string; paid?: string; interim?: Record<string, string> | null; stage0?: Record<string, string> | null } = {}) =>
    plan({ frozen: o.frozen ?? STAGE0_CHECKS_SINCE, scoring: SCORING100, heldOut: HOSTILE, cost: { ...COST, paid: o.paid ?? '$1,200' }, interim: o.interim === undefined ? INTERIM : o.interim }) + (o.stage0 === null ? '' : `\n## Stage 0\n${kv(o.stage0 ?? STAGE0)}\n`);
  const reader = (run: object | null) => (file: string) => (file === 'stage0.json' && run ? JSON.stringify(run) : null);

  test('a complete Stage 0 passes, and its run file must agree with it', () => {
    expect(checkPrereg(big())).toMatchObject({ ok: true, loop: { errors: [], warnings: [] } });
    expect(checkPrereg(big(), reader(RUN)).ok).toBe(true);
    expect(checkPrereg(big(), reader({ ...RUN, activation_pct: 60 })).loop.warnings).toEqual([{ section: 'Stage 0', message: 'run: stage0.json says activation_pct 60, the section says 70' }]);
    expect(checkPrereg(big(), reader(null)).loop.warnings).toEqual([{ section: 'Stage 0', message: 'run: stage0.json is not a readable file' }]);
  });

  test('missing, $25 or more, under 50% activation, a baseline at 75% or more, or no tasks or run line are reported as warnings', () => {
    expect(smokeWarnings(big({ stage0: null }))).toEqual(['Stage 0: missing:']);
    expect(smokeWarnings(big({ stage0: { ...STAGE0, spent: '$25' } }))).toEqual(['Stage 0: spent:']);
    expect(smokeWarnings(big({ stage0: { ...STAGE0, spent: '$30' } }))).toEqual(['Stage 0: spent:']);
    expect(smokeWarnings(big({ stage0: { ...STAGE0, activation: '49%' } }))).toEqual(['Stage 0: activation:']);
    expect(smokeWarnings(big({ stage0: { ...STAGE0, baseline: '75%' } }))).toEqual(['Stage 0: baseline:']);
    expect(smokeWarnings(big({ stage0: without(STAGE0, 'tasks') }))).toEqual(['Stage 0: tasks:']);
    expect(smokeWarnings(big({ stage0: { ...STAGE0, run: 'tbd' } }))).toEqual(['Stage 0: run:']);
    expect(smokeWarnings(big({ stage0: { ...STAGE0, activation: '-80%' } }))).toEqual(['Stage 0: activation:']);
    expect(smokeWarnings(big({ stage0: { ...STAGE0, baseline: '-5%' } }))).toEqual(['Stage 0: baseline:']);
    expect(smokeWarnings(big({ stage0: { ...STAGE0, tasks: '2.5' } }))).toEqual(['Stage 0: tasks:']);
    expect(checkPrereg(big(), reader({ ...RUN, baseline_pct: -5 })).loop.warnings[0]!.message).toContain('a percentage outside 0 to 100');
    expect(smokeWarnings(big({ stage0: { ...STAGE0, baseline: '40' } }))).toEqual(['Stage 0: baseline:']);
    expect(checkPrereg(big({ stage0: { ...STAGE0, baseline: '74.999%' } }), reader({ ...RUN, baseline_pct: 75 })).loop.warnings.map(e => e.message)).toEqual(['run: stage0.json itself misses a bar (spent below $25, activation at least 50%, baseline below 75%)']);
    expect(checkPrereg(big({ stage0: { ...STAGE0, spent: '$24.99' } }), reader({ ...RUN, spent_usd: 25 })).loop.warnings.map(e => e.message)).toEqual(['run: stage0.json itself misses a bar (spent below $25, activation at least 50%, baseline below 75%)']);
    expect(checkPrereg(big({ stage0: { ...STAGE0, activation: '66.7%' } }), reader({ ...RUN, activation_pct: 66.6667 })).ok).toBe(true);
    expect(checkPrereg(big().replace('\n## Stage 0', '\n## Stage 1\nnotes\n\n## Stage 0'), reader(RUN)).ok).toBe(true);
    expect(checkPrereg(big({ stage0: { ...STAGE0, spent: '$24.99', activation: '50%', baseline: '74%' } }), reader({ ...RUN, spent_usd: 24.99, activation_pct: 50, baseline_pct: 74 })).ok).toBe(true);
  });

  test('exact boundaries: Stage 0 is advisory below, at and above $500, with spent strictly below $25', () => {
    expect(checkPrereg(plan({ frozen: STAGE0_CHECKS_SINCE, scoring: SCORING100, heldOut: HOSTILE, cost: { ...COST, paid: '$499' } }))).toMatchObject({ ok: true, loop: { warnings: [{ section: 'Stage 0', message: 'missing: no smoke run reported' }], errors: [] } });
    expect(smokeWarnings(big({ paid: '$500', interim: null, stage0: null }))).toEqual(['Stage 0: missing:']);
    expect(checkPrereg(big({ paid: '$500', interim: null, stage0: { ...STAGE0, spent: '$24.99' } }), reader({ ...RUN, spent_usd: 24.99 }))).toMatchObject({ ok: true, loop: { errors: [] } });
    expect(smokeWarnings(big({ paid: '$500', interim: null, stage0: { ...STAGE0, spent: '$25' } }))).toEqual(['Stage 0: spent:']);
    expect(smokeWarnings(big({ paid: '$501', stage0: null }))).toEqual(['Stage 0: missing:']);
  });

  test(`a plan frozen before ${STAGE0_CHECKS_SINCE} gets warnings, not refusals`, () => {
    const r = checkPrereg(big({ frozen: '2026-12-01', stage0: null }));
    expect(r.ok).toBe(true);
    expect(r.loop.warnings.map(w => w.message.split(':')[0])).toEqual(['missing']);
    const at500 = checkPrereg(big({ frozen: '2026-12-01', paid: '$500', interim: null, stage0: null }));
    expect(at500).toMatchObject({ ok: true, loop: { paid: 500 } });
    expect(at500.loop.warnings.map(w => w.message.split(':')[0])).toEqual(['missing']);
  });

  test('the template carries the section, and prereg --check reads the run file beside the plan', () => {
    expect(preregTemplate()).toContain('\n## Stage 0\n<!-- Optional evidence: a smoke check');
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-stage0-')); dirs.push(d);
    fs.mkdirSync(path.join(d, 'plans'));
    fs.writeFileSync(path.join(d, 'plans', 'p.md'), big());
    fs.writeFileSync(path.join(d, 'plans', 'stage0.json'), JSON.stringify(RUN));
    const run = () => spawnSync(BIN, ['prereg', '--check', 'plans/p.md'], { cwd: d, encoding: 'utf8', timeout: 60_000 });
    const ok = run();
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).not.toContain('interim_look=required');
    fs.writeFileSync(path.join(d, 'plans', 'p.md'), big({ paid: '$500', interim: null }));
    const ok500 = run();
    expect(ok500.status, ok500.stderr).toBe(0);
    expect(ok500.stdout).not.toContain('PREREG_WARN: stage 0:');
    expect(ok500.stdout).not.toContain('interim_look=required');
    fs.writeFileSync(path.join(d, 'plans', 'p.md'), big());
    fs.writeFileSync(path.join(d, 'plans', 'stage0.json'), JSON.stringify({ ...RUN, baseline_pct: 90 }));
    const bad = run();
    expect(bad.status).toBe(0);
    expect(bad.stdout).toContain('PREREG_WARN: stage 0: run: stage0.json says baseline_pct 90, the section says 40');
    expect(bad.stderr).not.toContain('(EVAL_STAGE0_UNPROVEN)');
    expect(bad.stderr).not.toContain('PREREG_INCOMPLETE');
    fs.writeFileSync(path.join(d, 'plans', 'p.md'), big({ frozen: '2026-12-01', stage0: null }));
    const warn = run();
    expect(warn.status, warn.stderr).toBe(0);
    expect(warn.stdout).not.toContain('stage0=required');
    expect(warn.stdout).toContain(`PREREG_WARN: stage 0: missing: no smoke run reported`);
  });

  test('results --check verifies the Stage-0 run file too', () => {
    expect(checkResults(big(), '', null, null, reader(null)).warnings.map(i => i.code)).toContain('EVAL_STAGE0_UNPROVEN');
    expect(checkResults(big(), '', null, null, reader(RUN)).warnings.map(i => i.code)).not.toContain('EVAL_STAGE0_UNPROVEN');
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-stage0-')); dirs.push(d);
    fs.mkdirSync(path.join(d, 'plans'));
    fs.writeFileSync(path.join(d, 'plans', 'p.md'), big());
    fs.writeFileSync(path.join(d, 'plans', 'results.md'), '| arm | passed |\n| --- | --- |\n');
    fs.writeFileSync(path.join(d, 'plans', 'stage0.json'), JSON.stringify({ ...RUN, tasks: 3 }));
    const r = spawnSync(BIN, ['results', '--check', 'plans/p.md', 'plans/results.md'], { cwd: d, encoding: 'utf8', timeout: 60_000 });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('RESULTS_WARN: (EVAL_STAGE0_UNPROVEN) Smoke run: run: stage0.json says tasks 3');
  });

  test('prereg --check reads run files only inside the plan\'s repository or folder', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-stage0-')); dirs.push(d);
    fs.mkdirSync(path.join(d, 'plans'));
    fs.writeFileSync(path.join(d, 'stage0.json'), JSON.stringify(RUN));
    for (const run of ['../stage0.json', path.join(d, 'stage0.json')]) {
      fs.writeFileSync(path.join(d, 'plans', 'p.md'), big({ stage0: { ...STAGE0, run } }));
      const r = spawnSync(BIN, ['prereg', '--check', 'plans/p.md'], { cwd: d, encoding: 'utf8', timeout: 60_000 });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain(`PREREG_WARN: stage 0: run: ${run} is not a readable file`);
    }
  });
});
