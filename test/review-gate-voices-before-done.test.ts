/**
 * HARN-92 (harness-evals#681): on a gate-class diff, a clean pass before Step 11 ran (no --adversarial-ran) plans Step 11's
 * voices, never done, so gstack-review-plan, gstack-review-dispatch pass --voices and the receipt agree that the voices and
 * the targeted reader still owe a read of this head.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { nextStep, planReview, scanNumbers, type PlanInput } from '../lib/review-depth';

const PLAN = path.join(import.meta.dir, '..', 'bin', 'gstack-review-plan');
const DISPATCH = path.join(import.meta.dir, '..', 'bin', 'gstack-review-dispatch');
const none = scanNumbers({});
const gate = (o: Partial<PlanInput>): PlanInput => ({ paths: ['src/app.ts'], scope: { SCOPE_BACKEND: 'true' }, gateTagged: 1, diffLines: 120, targeted: { classes: ['gate'] }, history: { fullPasses: 0, last: 'none' }, numbers: none, ...o });
const roles = (p: ReturnType<typeof planReview>) => p.dispatches.map(d => `${d.role}:${d.name}:${d.effort}`);
const VOICES = ['adversarial-native:adversarial:full', 'outside-voice:outside-voice:host', 'targeted:targeted:full'];
const HARN_92 = { fullPasses: 3, last: 'full', pass1Depth: 'full', priorRounds: 0, priorFull: 0 } as const;

const dirs: string[] = [];
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });
function repo(): { dir: string; env: NodeJS.ProcessEnv; git: (...a: string[]) => string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-voices-'));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-voices-state-'));
  dirs.push(dir, state);
  const git = (...a: string[]) => spawnSync('git', a, { cwd: dir, encoding: 'utf8', timeout: 10_000 }).stdout.trim();
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't'); git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, 'README.md'), '# x\n'); git('add', '.'); git('commit', '-qm', 'base');
  git('checkout', '-qb', 'feat');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src/app.ts'), Array.from({ length: 40 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n');
  git('add', '.'); git('commit', '-qm', 'feat');
  return { dir, env: { ...process.env, GSTACK_STATE_ROOT: state }, git };
}
const harn92Flags = (head: string) => ['--pass', '3', '--last', 'full', '--pass1-depth', 'full', '--pr', '681', '--prior-rounds', '0', '--prior-full', '0', '--range-base', head];

// Value: protects=a clean read-only final review on a gate-class diff, before Step 11 ran, plans Step 11's three voices instead of done;
//   fails_when=the table returns done (\"the step applied no edits\") ahead of the voices, so pass --voices stages nothing and the receipt still
//   refuses the head for its missing targeted read (HARN-92 on harness-evals#681); why_new=HARN-92; seam=nextStep, planReview; no_claim=the voices' verdicts
describe('HARN-92: a clean gate-class pass before Step 11 plans the voices', () => {
  test('the read-only final review that applied no edits plans the three voices, then done once they ran', () => {
    expect(nextStep({ ...HARN_92, gate: true })).toMatchObject({ step: 'voices', reason: expect.stringContaining('the step applied no edits') });
    const p = planReview(gate({ history: HARN_92 }));
    expect([p.class, p.next.step, roles(p)]).toEqual(['gate', 'voices', VOICES]);
    expect(planReview(gate({ history: HARN_92, adversarialRan: true })).next).toEqual({ step: 'done', reason: 'the step applied no edits' });
  });
  test('any clean gate-class pass before Step 11 plans the voices; off gate class, or after Step 11, done stands', () => {
    for (const fullPasses of [1, 2, 3]) expect(nextStep({ fullPasses, last: 'full', gate: true }).step).toBe('voices');
    for (const fullPasses of [1, 2, 3]) expect(nextStep({ fullPasses, last: 'full' }).step).toBe('done');
    for (const fullPasses of [1, 2, 3]) expect(nextStep({ fullPasses, last: 'full', gate: true, adversarialRan: true }).step).toBe('done');
    expect(nextStep({ fullPasses: 1, last: 'full', gate: true, priorFull: 2 }).step).toBe('voices');
    expect(nextStep({ fullPasses: 1, last: 'full', gate: true, lean: true }).step).toBe('voices');
  });
});

// Value: protects=the bins agree on the HARN-92 head: gstack-review-plan prints NEXT: voices with the three voices, and pass --voices on
//   the same flags stages them instead of PASS: none; --adversarial-ran then prints done; fails_when=the plan prints NEXT: done and the
//   voices pass refuses (HARN-92); why_new=HARN-92; seam=bin/gstack-review-plan, bin/gstack-review-dispatch pass; no_claim=the readers' replies
describe('HARN-92 through the bins', () => {
  test('the plan and the voices pass agree on the clean gate-class head', () => {
    const r = repo();
    const head = r.git('rev-parse', 'HEAD');
    const flags = ['--gate-tagged', '1', ...harn92Flags(head)];
    const plan = spawnSync(PLAN, ['--base', 'main', ...flags], { cwd: r.dir, encoding: 'utf8', timeout: 60_000, env: r.env });
    expect(plan.status, plan.stderr).toBe(0);
    expect(plan.stdout).toMatch(/^REVIEW_PLAN: class=gate pass=3 next=voices dispatches=3 /m);
    expect(plan.stdout).toMatch(/^NEXT: voices \(gate class: Step 11's voices \(adversarial, outside, targeted\) run before the loop is done/m);
    const out = path.join(r.dir, '.state/run/s11');
    const pass = spawnSync(DISPATCH, ['pass', '--base', 'main', '--out', out, '--pass', 'harn92-s11', '--voices', '--', ...flags], { cwd: r.dir, encoding: 'utf8', timeout: 120_000, env: r.env });
    expect(pass.status, pass.stderr).toBe(0);
    expect(pass.stdout).not.toContain('PASS: none');
    expect(pass.stdout).toMatch(/^MANIFEST: file=\S+ pass=harn92-s11 readers=3 first=0 specialists=0 red-team=0 voices=3$/m);
    const after = spawnSync(PLAN, ['--base', 'main', ...flags, '--adversarial-ran'], { cwd: r.dir, encoding: 'utf8', timeout: 60_000, env: r.env });
    expect(after.stdout).toMatch(/^NEXT: done \(the step applied no edits\)$/m);
    const docs = spawnSync(PLAN, ['--base', 'main', '--gate-tagged', '0', ...harn92Flags(head)], { cwd: r.dir, encoding: 'utf8', timeout: 60_000, env: r.env });
    expect(docs.stdout).toMatch(/^NEXT: done \(the step applied no edits\)$/m);
  }, 120_000);
  test('a plain-docs commit after the targeted read carries it: the voices stand, with no review_required_no_readers refusal', () => {
    const r = repo();
    const read = r.git('rev-parse', 'HEAD');
    const first = spawnSync(PLAN, ['--base', 'main', '--gate-tagged', '1', '--pass', '1', '--last', 'full', '--range-base', read], { cwd: r.dir, encoding: 'utf8', timeout: 60_000, env: r.env });
    const readPatch = /targeted_patch_id=(\S+)/.exec(first.stdout)![1]!;
    fs.mkdirSync(path.join(r.dir, 'docs'));
    fs.writeFileSync(path.join(r.dir, 'docs/howto.md'), '# How to\nRun it twice.\n'); r.git('add', '.'); r.git('commit', '-qm', 'docs');
    const p = spawnSync(PLAN, ['--base', 'main', '--gate-tagged', '1', '--pass', '2', '--last', 'full', '--range-base', read, '--targeted-ran', readPatch], { cwd: r.dir, encoding: 'utf8', timeout: 60_000, env: r.env });
    expect(p.status, p.stderr).toBe(0);
    expect(p.stdout).toMatch(/^NEXT: voices \(gate class: Step 11's voices \(adversarial, outside, targeted\) run before the loop is done/m);
    expect(p.stdout).toMatch(/^DISPATCH: adversarial-native adversarial /m);
  }, 120_000);
  test('Step 11 after voices that stand before done finishes as after done: queued fixes take decision 2', () => {
    const text = fs.readFileSync(path.join(import.meta.dir, '..', 'ship', 'sections', 'adversarial.md'), 'utf8').replace(/\s+/g, ' ');
    expect(text).toContain("After `NEXT: voices` whose reason says `before the loop is done`, Finish the adversarial phase applies its decisions as after `NEXT: done`: queued fixes take decision 2");
  });
  test('a gate-class pass naming no fix while the PR has unreviewed runtime commits since --range-base still refuses', () => {
    const r = repo();
    const passHead = r.git('rev-parse', 'HEAD');
    fs.appendFileSync(path.join(r.dir, 'src/app.ts'), 'export const late = 1;\n'); r.git('commit', '-qam', 'unreviewed');
    const p = spawnSync(PLAN, ['--base', 'main', '--gate-tagged', '1', '--pass', '1', '--last', 'full', '--range-base', passHead], { cwd: r.dir, encoding: 'utf8', timeout: 60_000, env: r.env });
    expect(p.status).toBe(3);
    expect(p.stderr).toContain('review_required_no_readers');
  }, 60_000);
});
