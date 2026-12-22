import { describe, test, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { classifyDiff, classifyPath, dataCandidate, PREREG_PATH, depthFor, gateScanNeeded, depthOfCommitInput, diffCommand, isGatePath, nextStep, planReview, reviewPlanLine, scanNumbers, DEPTH_RULES, ROLE_EFFORT, FULL_PASS_CAP, SCOPED_RANGE_LINES, type DepthError, type PlanInput } from '../lib/review-depth';
import { summarizeReviewLoop } from '../lib/review-scope';
import { sectionTexts } from '../lib/review-brief';
import { createHash } from 'node:crypto';
import { asMainBeforeGst3562 } from './helpers/gst3562-replay';
import { asMainBeforeGst4140 } from './helpers/gst4140-replay';
import { asMainBeforeHarn92 } from './helpers/harn92-replay';
import { asMainBeforeLightSplit } from './helpers/light-reliability-replay';

const ROOT = path.join(import.meta.dir, '..');
const none = scanNumbers({});
const base = (o: Partial<PlanInput>): PlanInput => ({ paths: ['src/app.ts'], scope: { SCOPE_BACKEND: 'true', SCOPE_STATE_MACHINE: 'false' }, gateTagged: 0, diffLines: 120, history: { fullPasses: 0, last: 'none' }, numbers: none, ...o });
const roles = (p: ReturnType<typeof planReview>) => p.dispatches.map(d => `${d.role}:${d.name}:${d.effort}`);
const batch = (p: ReturnType<typeof planReview>) => p.dispatches.find(d => d.role === 'specialist' && d.name === 'batched')?.checklists;

describe('classifyPath: agent-read markdown is code', () => {
  test.each([
    ['README.md', 'docs'], ['CHANGELOG.md', 'docs'], ['docs/howto-x.md', 'docs'], ['TODOS.md', 'docs'],
    ['ship/SKILL.md.tmpl', 'code'], ['review/SKILL.md', 'code'], ['ship/sections/review-army.md', 'code'], ['scripts/resolvers/review-army.ts', 'code'],
    ['docs/review-policy.md', 'code'], ['autoplan/DRIVER.md.tmpl', 'code'], ['captain/templates/brief.md', 'code'], ['AGENTS.md', 'code'], ['review/specialists/security.md', 'code'],
    ['test/review-depth.test.ts', 'tests'], ['src/a.test.ts', 'tests'], ['pkg/x_test.go', 'tests'], ['test/fixtures/a.json', 'tests'],
    ['lib/review-depth.ts', 'code'], ['package.json', 'code'],
  ])('%s -> %s', (p, c) => expect(classifyPath(p)).toBe(c as any));
});

describe('classifyDiff', () => {
  test('docs only stays docs', () => expect(classifyDiff({ paths: ['README.md', 'docs/a.md'], gateTagged: null }).class).toBe('docs'));
  test('a skill-template-only diff is code, not docs', () => expect(classifyDiff({ paths: ['ship/SKILL.md.tmpl'], gateTagged: 0 }).class).toBe('code'));
  test('mixed diff takes the most restrictive class', () => {
    expect(classifyDiff({ paths: ['README.md', 'test/a.test.ts'], gateTagged: 0 }).class).toBe('tests');
    expect(classifyDiff({ paths: ['README.md', 'lib/a.ts'], gateTagged: 0 }).class).toBe('code');
  });
  test('a scope error fails closed to code', () => expect(classifyDiff({ paths: ['README.md'], scope: { SCOPE_ERROR: 'unmatched' }, gateTagged: 0 }).class).toBe('code'));
  test('code with the gate scan unavailable fails closed to gate', () => expect(classifyDiff({ paths: ['lib/a.ts'], gateTagged: null }).class).toBe('gate'));
  test.each([
    [{ scope: { SCOPE_AUTH: 'true' } }], [{ scope: { SCOPE_MIGRATIONS: 'true' } }], [{ gateTagged: 2 }],
    [{ paths: ['lib/a.ts', '.github/workflows/ci.yml'] }], [{ paths: ['lib/a.ts', 'lib/credentials.ts'] }], [{ deleted: ['lib/old.ts'] }],
  ])('gate signal %j raises code to gate', (o: any) => expect(classifyDiff({ paths: ['lib/a.ts'], gateTagged: 0, ...o }).class).toBe('gate'));
  test('docs never become gate from code-only signals', () => expect(classifyDiff({ paths: ['README.md'], gateTagged: null, deleted: ['docs/old.md'] }).class).toBe('docs'));
});

describe('nextStep: the transition table', () => {
  test('pass 1 is full', () => expect(nextStep({ fullPasses: 0, last: 'none' }).step).toBe('full'));
  test('no edits is done', () => expect(nextStep({ fullPasses: 1, last: 'full' }).step).toBe('done'));
  test('a fixed blocker earns full pass 2', () => expect(nextStep({ fullPasses: 1, last: 'full', fixedBlocking: true }).step).toBe('full'));
  test('below-floor fixes after pass 1 earn a full pass on the range, never a fix-check (GST-3562 A)', () => expect(nextStep({ fullPasses: 1, last: 'full', fixedBelow: true })).toMatchObject({ step: 'full', reason: expect.stringContaining('GST-3562 A') }));
  test('a fix touching gate code earns a full pass instead of a fix-check', () => expect(nextStep({ fullPasses: 1, last: 'full', fixedBelow: true, touchedGate: true }).step).toBe('full'));
  // No round limit: a fix gets the same next step at every count, a blocker left open stops, and a light pass whose fixes change
  //   no runtime lines is done.
  test('a fix in round 2, 3 or 100 plans what the same fix in round 1 plans', () => {
    for (const fix of [{ fixedBlocking: true }, { fixedBlocking: true, touchedGate: true }, { fixedBelow: true }, { fixedBelow: true, rangeRuntimeLines: 0 }, { touchedGate: true }, { blockingOpen: true }, {}])
      for (const depth of ['light', 'standard', 'full'] as const) for (const fullPasses of [2, 3, 100])
        expect(nextStep({ fullPasses, last: 'full', ...fix }, depth)).toEqual(nextStep({ fullPasses: 1, last: 'full', ...fix }, depth));
    expect(nextStep({ fullPasses: 100, last: 'full', fixedBlocking: true })).toMatchObject({ step: 'full', reason: expect.stringContaining('full pass on the range') });
    expect(nextStep({ fullPasses: 100, last: 'full', fixedBelow: true, rangeRuntimeLines: 0 }, 'light')).toMatchObject({ step: 'done', reason: expect.stringContaining('notes') });
  });
  test('a light pass 1 whose below-floor fixes change no runtime lines is done; a runtime fix or a deeper diff gets the full pass on the range (GST-3562 A)', () => {
    expect(nextStep({ fullPasses: 1, last: 'full', fixedBelow: true, rangeRuntimeLines: 0 }, 'light').step).toBe('done');
    for (const [rangeRuntimeLines, depth] of [[3, 'light'], [0, 'full'], [undefined, 'light']] as const) {
      expect(nextStep({ fullPasses: 1, last: 'full', fixedBelow: true, rangeRuntimeLines }, depth)).toMatchObject({ step: 'full', reason: expect.stringContaining('never a fix-check (R51, GST-3562 A)') });
    }
  });
  test('a blocker left open after a later round stops', () => expect(nextStep({ fullPasses: 2, last: 'full', blockingOpen: true }).step).toBe('stop'));
  test('a blocker open with no fix stops', () => expect(nextStep({ fullPasses: 1, last: 'full', blockingOpen: true }).step).toBe('stop'));
});

// Value: protects=on gate class Step 11's adversarial, outside and targeted voices run before any owner exit, at any round; fails_when=a gate-class stop comes before Step 11 (C6-36 after-opus: next=stop, no voice ran), or a fix in a later round stops instead of being reviewed;
//   why_new=GST-967; seam=nextStep, planReview; no_claim=the voices' verdicts
describe('GST-967: an owner stop never comes before the gate-class voices', () => {
  const open = { fullPasses: 2, last: 'full', blockingOpen: true } as const;
  test('a gate-class blocker stop runs Step 11\'s voices first, then stops; a fix in a later round is reviewed instead', () => {
    for (const fullPasses of [1, 2, 3, 100]) {
      expect(nextStep({ ...open, fullPasses, gate: true })).toMatchObject({ step: 'voices', reason: expect.stringContaining("Step 11's voices") });
      expect(nextStep({ ...open, fullPasses, gate: true, adversarialRan: true }).step).toBe('stop');
      expect(nextStep({ ...open, fullPasses }).step).toBe('stop');
      expect(nextStep({ fullPasses, last: 'full', fixedBlocking: true, gate: true })).toMatchObject({ step: 'full', reason: expect.stringContaining('full pass on the range') });
    }
  });
  test('C6-36 run 1 replanned: a later round\'s fix gets a full pass with Step 11\'s three voices; a blocker left open lists the voices, and once they ran the stop stands', () => {
    for (const fullPasses of [2, 3]) {
      const p = planReview(base({ gateTagged: 1, targeted: { classes: ['gate'] }, history: { fullPasses, last: 'full', fixedBlocking: true, touchedGate: true } }));
      expect([p.class, p.next.step, roles(p)]).toEqual(['gate', 'full', ['specialist:batched:medium', 'red-team:red-team:full', 'adversarial-native:adversarial:full', 'outside-voice:outside-voice:host', 'targeted:targeted:full']]);
    }
    const v = planReview(base({ gateTagged: 1, targeted: { classes: ['gate'] }, history: open }));
    expect([v.class, v.next.step, roles(v)]).toEqual(['gate', 'voices', ['adversarial-native:adversarial:full', 'outside-voice:outside-voice:host', 'targeted:targeted:full']]);
    expect(planReview(base({ gateTagged: 1, adversarialRan: true, targeted: { classes: ['gate'] }, history: open })).next.step).toBe('stop');
  });
  test('docs/review-policy.md\'s transitions table and rule 3 say both', () => {
    const doc = fs.readFileSync(path.join(ROOT, 'docs', 'review-policy.md'), 'utf8');
    const table = doc.slice(doc.indexOf('<a id="transitions"></a>'), doc.indexOf('<a id="scoped-pass"></a>'));
    expect(table).toContain("| a stop (any row above) on gate class before Step 11's voices ran | Step 11's voices (adversarial, outside, targeted), then ask again with `--adversarial-ran` |");
    expect(table).toContain('| a later round that fixed anything, blocking or below the floor | full pass on the range |');
    expect(table).not.toContain('granted before GST-3562');
    expect(doc).toContain('3. **No round limit**');
  });
});

/**
 * GST-967's safety property, as a permanent invariant over the transitions table (Captain, 2026-11-02: the invariant is the
 * gate, a reader the second check). Every state: passes 0-3, each last step, every mix of the four fix flags, gate class or
 * not, Step 11 run or not. Grants left the table in GST-3562 part 4.
 */
describe('GST-967 invariant: no gate-class owner exit before Step 11\'s voices', () => {
  // Value: protects=a gate-class plan never stops (the exit where the owner may ship with open notes) before Step 11's adversarial, outside and targeted voices ran, and voices is planned only then and dispatches all three
  //   why_new=GST-967 (three earlier fixes failed open and a reviewer caught each after the fact); seam=nextStep, planReview; no_claim=the parent following NEXT
  test('every state of the table holds the property', () => {
    let states = 0, voices = 0;
    for (const fullPasses of [0, 1, 2, 3]) for (const last of ['none', 'full'] as const) for (let bits = 0; bits < 16; bits++)
      for (const gate of [false, true]) for (const adversarialRan of [false, true]) {
        const h = { fullPasses, last, fixedBlocking: !!(bits & 1), fixedBelow: !!(bits & 2), blockingOpen: !!(bits & 4), touchedGate: !!(bits & 8), gate, adversarialRan };
        const n = nextStep(h);
        const ungated = nextStep({ ...h, gate: false }).step;
        states++;
        if (gate && !adversarialRan) expect([n.step === 'stop', n.step === 'done']).toEqual([false, false]);
        if (n.step === 'voices') { voices++; expect([gate, adversarialRan, ungated === 'stop' || ungated === 'done', n.thenDone === (ungated === 'done' || undefined)]).toEqual([true, false, true, true]); }
      }
    expect(states).toBe(4 * 2 * 16 * 2 * 2);
    expect(voices > 0).toBe(true);
    const gatePlan = (o: Partial<PlanInput>) => planReview(base({ gateTagged: 1, targeted: { classes: ['gate'] }, ...o }));
    for (const fullPasses of [1, 2]) for (let bits = 0; bits < 16; bits++) {
      const p = gatePlan({ history: { fullPasses, last: 'full', fixedBlocking: !!(bits & 1), fixedBelow: !!(bits & 2), blockingOpen: !!(bits & 4), touchedGate: !!(bits & 8) } });
      expect(p.next.step).not.toBe('stop');
      if (p.next.step === 'voices') expect(p.dispatches.map(d => d.role)).toEqual(['adversarial-native', 'outside-voice', 'targeted']);
    }
  });
});

/**
 * The GST-967 dispatch-superset no-loss check (crew rule 2026-10-30; replay 'GST-967' in test/fixtures/review-pins/replays/GST-967.json).
 * On a 1,440-case grid (five diffs: light, standard, gate, docs, tests; passes 0-2; last none, full or fix-check; every mix of
 * the four fix flags; Step 11 run or not), main's planReview at 1022f4f (v1.92.81.0) hashes to MAIN_PLANS. The branch's plan,
 * with each voices step read back as main's stop (its reason is the parenthesised tail, no dispatch), hashes to the same value,
 * and every voices step is a gate-class stop before Step 11 that adds exactly Step 11's three voices. No grant is passed (main
 * takes none). The brief bodies lib/review-brief.ts cuts from the ship sections hash to MAIN_SECTIONS: main's bodies plus
 * GST-508's exclude-pathspec placeholders (replay 'GST-508+GST-464+GST-967': the merged bodies minus main's are the wave's minus fc292e22f),
 * then GST-1821's last-line VERDICT request in the outside brief (replay 'GST-1821'), then GSTA-812's agents/ boundary
 * sentence in the outside brief (replay 'GSTA-812').
 * GST-2547 (R51) adds one reader and drops none: a light runtime-0 full step on the tests diff dispatches one batched reader on
 * the Testing checklist where main dispatched nothing; asMainBeforeR51 checks that reader and reads the plan back as main's.
 */
const R51_SKIP = 'red-team and adversarial-native (light depth, runtime 0: one batched reader reads the tests diff, R51)';
function asMainBeforeR51(p: ReturnType<typeof planReview>): { dispatches: typeof p.dispatches; skipped: string[]; added: boolean } {
  if (!(p.class === 'tests' && p.next.step === 'full' && p.stepDepth === 'light')) return { dispatches: p.dispatches, skipped: p.skipped, added: false };
  expect(p.dispatches[0]).toEqual({ role: 'specialist', name: 'batched', effort: ROLE_EFFORT.specialist, exclude: [], checklists: ['testing'] });
  const at = p.skipped.indexOf('specialists except testing (tests class)');
  expect(p.skipped.slice(at, at + 2)).toEqual(['specialists except testing (tests class)', R51_SKIP]);
  return { dispatches: p.dispatches.slice(1), skipped: [...p.skipped.slice(0, at), 'specialists, red-team and adversarial-native (light depth, runtime 0)', ...p.skipped.slice(at + 2)], added: true };
}
/**
 * GST-3187 adds review and drops none: after a full pass, a fix that touched a gate-class path with no other fix flag plans its
 * review (a full pass on the range, or the owner stop at the cap, with Step 11's voices first on gate class) where main planned
 * done "the step applied no edits". asMainBeforeGst3187 checks each such case and reads it back as main's plan, which is the
 * same input with touchedGate unset.
 */
function asMainBeforeGst3187(input: PlanInput, p: ReturnType<typeof planReview>): { plan: ReturnType<typeof planReview>; changed?: string } {
  const h = input.history;
  if (!(h.last === 'full' && h.touchedGate && !h.fixedBlocking && !h.fixedBelow && !h.blockingOpen)) return { plan: p };
  expect(['full', 'stop', 'voices']).toContain(p.next.step);
  const mainInput = { ...input, history: { ...h, touchedGate: false } };
  const main = asMainBeforeHarn92(mainInput, planReview(mainInput)).plan;
  expect(main.next).toEqual({ step: 'done', reason: 'the step applied no edits' });
  return { plan: main, changed: p.next.step };
}
const MAIN_PLANS = '9d13d6bae86bfc9207ce7e0cec8da5b33db2518c1653e8e009160a98b0f04c89';
const R51_CASES = 28;
/**
 * GST-3562 A (the Captain's rule-15 ruling of 2026-11-23, approval a-6ec01c09edf8: "Only B removes a reader that can block a
 * merge. A replaces narrow re-checks with full rounds…"): asMainBeforeGst3562 (test/helpers/gst3562-replay.ts) replans each
 * grid case with main's transition table at 0408128, checks that every case the branch changes is an allowed kind, and reads it
 * back as main's plan before the GST-3187 and R51 adapters run. On this grid: (a) 20 fix-checks become a full pass on the
 * range, (d) 10 cases main left done with an unread below-floor fix get their review, and (e) 60 stops (or voices before a stop)
 * on a blocker fixed or a gate edit at the cap become a full pass on the range, (b) 80 open-blocker stops drop the round cap from their reason; (h) the 480 cases whose last
 * step was a fix-check are histories gstack-review-plan no longer accepts (GST-3562 part 4) and read back as main's plan.
 */
const GST3562_967_CASES = { a: 20, b: 80, d: 10, e: 60, h: 480 };
/**
 * GST-4140 adds readers and drops none (test/helpers/gst4140-replay.ts): after Step 11 ran, a full pass at standard or full depth
 * on code or gate class lists the outside voice again, and the read-only final review lists the native adversarial again too.
 */
const GST4140_967_CASES = { 'gate:outside': 38, 'light:outside': 28, 'standard:outside': 38 };
/* HARN-92 adds readers and drops none (test/helpers/harn92-replay.ts): on gate class before Step 11 ran, a loop main left done plans Step 11's voices first; each such case reads back as main's done. */
const MAIN_SECTIONS = 'e433ffc614ab8245b59a5857c8a77897b3e86c9bd328378950db0dd8b6cc2877';
/** The case as main planned it while a fixed blocker still raised a light diff to standard; a new CRITICAL raises it to the same readers. */
const asMainWhenAFixRaised = (input: PlanInput): PlanInput =>
  input.history.fixedBlocking && planReview(input).depth === 'light' ? { ...input, criticalFound: true } : input;

describe('GST-967 dispatch-superset no-loss check', () => {
  // Value: protects=the no-loss rule for review-depth changes: GST-967 drops, renames and re-efforts no reviewer main dispatches on any grid case, changes no brief body, and GST-3562 A changes only the kinds its replay allows; fails_when=a non-stop plan changes outside those kinds, a voices step appears off gate class or after Step 11, it dispatches anything but the three voices, or a brief body moves;
  //   why_new=GST-967; seam=planReview, sectionTexts; no_claim=what the added voices find (they only add coverage)
  test('the grid matches main except gate-class stops before Step 11, which add only the three voices; brief bodies are main\'s', () => {
    const sha = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
    const fixtures: Record<string, Partial<PlanInput>> = {
      light: { paths: ['src/app.ts'], scope: { SCOPE_BACKEND: 'true', SCOPE_STATE_MACHINE: 'false' }, gateTagged: 0, diffLines: 120 },
      standard: { paths: ['src/app.ts'], scope: { SCOPE_BACKEND: 'true', SCOPE_STATE_MACHINE: 'false' }, gateTagged: 0, diffLines: 120, floor: 'standard' },
      gate: { paths: ['src/app.ts'], scope: { SCOPE_BACKEND: 'true' }, gateTagged: 1, diffLines: 120, targeted: { classes: ['gate'] } },
      docs: { paths: ['README.md'], scope: {}, gateTagged: null, diffLines: 30 },
      tests: { paths: ['test/a.test.ts'], scope: { SCOPE_TESTS: 'true' }, gateTagged: 0, diffLines: 40 },
    };
    const rows: unknown[] = [];
    let voices = 0;
    let r51 = 0;
    const gst3187: Record<string, number> = {};
    const gst3562: Record<string, number> = {};
    const gst4140: Record<string, number> = {};
    const harn92: Record<string, number> = {};
    const lightSplit: Record<string, number> = {};
    for (const [name, f] of Object.entries(fixtures)) for (const fullPasses of [0, 1, 2]) for (const last of ['none', 'full', 'fix-check'] as const) for (let bits = 0; bits < 16; bits++) for (const adversarialRan of [false, true]) {
      const history = { fullPasses, last, fixedBlocking: !!(bits & 1), fixedBelow: !!(bits & 2), blockingOpen: !!(bits & 4), touchedGate: !!(bits & 8) };
      const input = asMainWhenAFixRaised({ ...f, numbers: none, history, adversarialRan } as PlanInput);
      const { plan: harn, added: h92 } = asMainBeforeHarn92(input, planReview(input));
      if (h92) harn92[name] = (harn92[name] ?? 0) + 1;
      const { plan: branch, kind } = asMainBeforeGst3562(input, harn);
      if (kind) gst3562[kind] = (gst3562[kind] ?? 0) + 1;
      const { plan: main0408128, kind: added } = asMainBeforeGst4140(input, branch);
      if (added) gst4140[`${name}:${added}`] = (gst4140[`${name}:${added}`] ?? 0) + 1;
      const { plan: preLight, changed } = asMainBeforeGst3187(input, main0408128);
      if (changed) gst3187[`${name}:${changed}`] = (gst3187[`${name}:${changed}`] ?? 0) + 1;
      const { plan: p, split } = asMainBeforeLightSplit(input, preLight);
      if (split) lightSplit[name] = (lightSplit[name] ?? 0) + 1;
      let { step, reason } = p.next;
      const back = asMainBeforeR51(p);
      if (back.added) r51++;
      let dispatches = back.dispatches;
      if (step === 'voices') {
        voices++;
        expect([p.class, adversarialRan, dispatches.map(d => `${d.role}:${d.effort}`)]).toEqual(['gate', false, ['adversarial-native:full', 'outside-voice:host', 'targeted:full']]);
        [step, reason, dispatches] = ['stop', reason.slice(reason.indexOf('--adversarial-ran (') + '--adversarial-ran ('.length, -1), []];
      }
      rows.push({ name, fullPasses, last, bits, adversarialRan, class: p.class, step, reason, dispatches, skipped: back.skipped });
    }
    expect([rows.length, voices, r51, sha(rows)]).toEqual([1440, 71, R51_CASES, MAIN_PLANS]);
    expect(gst3187).toEqual({
      'docs:full': 4, 'docs:stop': 2, 'gate:full': 4, 'gate:stop': 1, 'gate:voices': 1, 'light:full': 4, 'light:stop': 2, 'standard:full': 4, 'standard:stop': 2, 'tests:full': 4, 'tests:stop': 2,
    });
    expect(gst3562).toEqual(GST3562_967_CASES);
    expect(gst4140).toEqual(GST4140_967_CASES);
    expect(harn92).toEqual({ gate: 6 });
    expect(Object.keys(lightSplit)).toEqual(['light']);
    expect(lightSplit.light).toBeGreaterThan(0);
    expect(sha(sectionTexts(ROOT))).toBe(MAIN_SECTIONS);
  });
});

describe('GST-972 follow-up: review-exclude and default-base are gate paths; harness pins are code', () => {
  // Value: protects=full review on edits to what reviewers never see (review-exclude) and to the diff base (default-base), and code-class review on harness pin edits; fails_when=either module plans light depth with no gate class, or a scripts/harness-pins file classifies as tests or as unconsumed data;
  //   why_new=GST-972 item 4 and the GST-1084 pin split (#3903) dropped both to light or test-only plans; seam=classifyPath, classifyDiff, planReview; no_claim=what the reviewers find
  test.each(['lib/review-exclude.ts', 'lib/default-base.ts'])('%s is a gate path: gate class, full depth', p => {
    expect(isGatePath(p)).toBe(true);
    const c = classifyDiff({ paths: [p], gateTagged: 0, perPath: [{ path: p, lines: 1, binary: false }] });
    expect([c.class, depthFor({ cls: c.class, runtimeLines: c.runtimeLines ?? 0, errors: c.errors, risk: c.risk })]).toEqual(['gate', 'full']);
  });
  test('a harness pin is code, never test or data; a review pin fixture stays tests', () => {
    expect(['scripts/harness-pins/test/helpers/e2e-gate.ts.json', 'scripts/harness-pins/scripts/lib/paid-plan.ts.json'].map(p => [classifyPath(p), dataCandidate(p)])).toEqual([['code', false], ['code', false]]);
    expect(classifyPath('test/fixtures/review-pins/files/lib/review-depth.ts.json')).toBe('tests');
  });
  test('a harness helper edit with its pin plans the code-class reviewers, even when no code names the pin', () => {
    const paths = ['test/helpers/e2e-gate.ts', 'scripts/harness-pins/test/helpers/e2e-gate.ts.json'];
    const p = planReview(base({ paths, scope: { SCOPE_TESTS: 'true' }, diffLines: 20, consumed: [] }));
    expect([p.class, roles(p)]).toEqual(['code', ['specialist:batched:full', 'adversarial-native:adversarial:full']]);
    expect(batch(p)).toEqual(expect.arrayContaining(['testing', 'reliability']));
  });
});

/**
 * The GST-972 follow-up no-loss check (crew rule 2026-10-30; replay 'GST-972' in test/fixtures/review-pins/replays/GST-972.json).
 * On the GST-967 history grid, each changed case runs on its real paths and on a stand-in (a path main and the branch both
 * classify the way main classified the real one). Main's planReview at 1ccab0d (v1.94.24.0) on the real paths hashes to
 * MAIN_972_PLANS, and so does the branch's on the stand-ins, so the stand-in plans are main's. On the real paths the branch only
 * raises class and depth and keeps every reader main dispatched, at the same effort or higher, with one exception: light's
 * batched reader, which carries the Red Team prompt at full effort, becomes full depth's batched reader at the specialist
 * effort, while the Red Team keeps full effort as its own dispatch.
 */
const MAIN_972_PLANS = '798e56faf8a44c182b77e1638b9a80c554a5d727bb56a84786b1c11507b31030';
/**
 * GST-3562 A (the Captain's rule-15 ruling of 2026-11-23, approval a-6ec01c09edf8: "Only B removes a reader that can block a
 * merge. A replaces narrow re-checks with full rounds…"): both grids, the real paths (0) and the stand-ins (1), go through
 * asMainBeforeGst3562 first, which checks each changed step is an allowed kind and plans it with main's table at 0408128, so this
 * check still compares only the GST-972 class and depth moves. Per grid: (a) 16 fix-checks become a full pass on the range,
 * (d) 8 unread below-floor fixes get their review, (e) 48 cap stops become a full pass on the range, (b) 64 open-blocker stops drop the round cap from their reason, (h) 384 fix-check histories
 * are retired inputs (GST-3562 part 4).
 */
const GST3562_972_CASES = { '0:a': 16, '0:b': 64, '0:d': 8, '0:e': 48, '0:h': 384, '1:a': 16, '1:b': 64, '1:d': 8, '1:e': 48, '1:h': 384 };
describe('GST-972 follow-up no-loss check', () => {
  // Value: protects=the no-loss rule for review-depth changes: the GST-972 follow-up drops no reviewer main dispatched and lowers no class, depth or effort beyond the named Red Team split; fails_when=a stand-in stops matching main's plans, a reader disappears, a class or depth falls, or an effort falls anywhere else;
  //   why_new=GST-972 follow-up; seam=planReview; no_claim=what the added readers find (they only add coverage)
  test('the changed cases only raise class and depth and keep every reader main dispatched', () => {
    const sha = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
    const cases: Record<string, [string[], string[], Record<string, string>]> = {
      'review-exclude': [['lib/review-exclude.ts'], ['lib/plain-module.ts'], { SCOPE_BACKEND: 'true' }],
      'default-base': [['lib/default-base.ts'], ['lib/plain-module.ts'], { SCOPE_BACKEND: 'true' }],
      'helper+pin': [['test/helpers/e2e-gate.ts', 'scripts/harness-pins/test/helpers/e2e-gate.ts.json'], ['test/helpers/e2e-gate.ts', 'test/helpers/e2e-gate.ts.json'], { SCOPE_TESTS: 'true' }],
      pin: [['scripts/harness-pins/scripts/lib/paid-plan.ts.json'], ['scripts/lib/paid-plan.ts.json'], {}],
    };
    const gst3562: Record<string, number> = {};
    const gst4140: Record<string, number> = {};
    const harn92: Record<string, number> = {};
    const grid = (pick: 0 | 1) => {
      const rows: { name: string; fullPasses: number; last: string; bits: number; adversarialRan: boolean; class: string; depth: string; step: string; dispatches: { role: string; name: string; effort: string; checklists: string[] }[] }[] = [];
      for (const [name, c] of Object.entries(cases)) for (const fullPasses of [0, 1, 2]) for (const last of ['none', 'full', 'fix-check'] as const) for (let bits = 0; bits < 16; bits++) for (const adversarialRan of [false, true]) {
        const history = { fullPasses, last, fixedBlocking: !!(bits & 1), fixedBelow: !!(bits & 2), blockingOpen: !!(bits & 4), touchedGate: !!(bits & 8) };
        const input = asMainWhenAFixRaised({ paths: c[pick], scope: c[2], gateTagged: 0, diffLines: 40, consumed: [], numbers: none, history, adversarialRan } as PlanInput);
        const { plan: harn, added: h92 } = asMainBeforeHarn92(input, planReview(input));
        if (h92) harn92[`${pick}:${name}`] = (harn92[`${pick}:${name}`] ?? 0) + 1;
        const { plan: branch, kind } = asMainBeforeGst3562(input, harn);
        if (kind) gst3562[`${pick}:${kind}`] = (gst3562[`${pick}:${kind}`] ?? 0) + 1;
        const { plan: main0408128, kind: added } = asMainBeforeGst4140(input, branch);
        if (added) gst4140[`${pick}:${added}`] = (gst4140[`${pick}:${added}`] ?? 0) + 1;
        const preLight = pick ? asMainBeforeGst3187(input, main0408128).plan : main0408128;
        const p = asMainBeforeLightSplit(input, preLight).plan;
        rows.push({ name, fullPasses, last, bits, adversarialRan, class: p.class, depth: p.depth, step: p.next.step, dispatches: (pick ? asMainBeforeR51(p).dispatches : p.dispatches).map(d => ({ role: d.role, name: d.name, effort: d.effort, checklists: d.checklists ?? [] })) });
      }
      return rows;
    };
    const main = grid(1);
    expect(sha(main)).toBe(MAIN_972_PLANS);
    const rank: Record<string, number> = { docs: 0, tests: 1, code: 2, gate: 3, light: 0, standard: 1, full: 2, medium: 1, host: 2 };
    const readers = (r: (typeof main)[number]) => new Map(r.dispatches.flatMap(d => d.role === 'specialist' ? d.checklists.map(c => [c === 'red-team' ? 'red-team' : `checklist:${c}`, d.effort] as const) : [[d.role, d.effort] as const]));
    const moves: Record<string, number> = {};
    let split = 0;
    grid(0).forEach((b, i) => {
      const m = main[i]!;
      const move = `${m.name}: ${m.class}/${m.depth} -> ${b.class}/${b.depth}`;
      moves[move] = (moves[move] ?? 0) + 1;
      expect([rank[b.class]! >= rank[m.class]!, rank[b.depth]! >= rank[m.depth]!]).toEqual([true, true]);
      const mr = readers(m), br = readers(b);
      for (const [reader, effort] of mr) {
        expect([move, reader, br.has(reader)]).toEqual([move, reader, true]);
        if (rank[br.get(reader)!]! >= rank[effort]!) continue;
        expect([reader.startsWith('checklist:'), m.depth, effort, br.get(reader), mr.get('red-team'), br.get('red-team')]).toEqual([true, 'light', 'full', ROLE_EFFORT.specialist, 'full', 'full']);
        split++;
      }
    });
    expect([main.length, split, moves]).toEqual([1152, 168, {
      'review-exclude: code/light -> gate/full': 288, 'default-base: code/light -> gate/full': 288, 'helper+pin: tests/light -> code/light': 288, 'pin: docs/light -> code/light': 288,
    }]);
    expect(gst3562).toEqual(GST3562_972_CASES);
    expect(gst4140).toEqual({ '0:outside': 132, '1:outside': 56 });
    expect(harn92).toEqual({ '0:default-base': 6, '0:review-exclude': 6 });
  });
});

describe('GST-2547: a tests-only diff gets one reader (R51)', () => {
  // Value: protects=R51's one reviewer on a tests diff and the rule that only a human-docs diff (R81) may plan zero readers on pass 1; fails_when=a tests diff, or code with no runtime lines, plans no dispatch, a tests diff plans more than one reader or a second round after a clean pass, or the docs, code, gate and security plans move;
  //   why_new=HARN-1 (harness-evals#425): a tests-only diff printed dispatches=0 and the only review was the author's core read; seam=planReview; no_claim=what the reader finds
  const off: PlanInput['shape'] = { panel: 'off', readerModel: 'lane', platform: 'off', head: 'h', platformReview: null };
  const tests = { paths: ['test/clock.test.ts'], scope: { SCOPE_TESTS: 'true' }, diffLines: 12 };
  test.each([['panel all', undefined], ['review.panel off', off]] as const)('%s: one batched Testing reader on pass 1, then done after a clean pass or below-floor fixes', (_, shape) => {
    const p = planReview(base({ ...tests, shape }));
    expect([p.class, p.depth, roles(p), batch(p)]).toEqual(['tests', 'light', ['specialist:batched:medium'], ['testing']]);
    const after = (h: Partial<PlanInput['history']>) => planReview(base({ ...tests, shape, history: { fullPasses: 1, last: 'full', ...h } })).next.step;
    expect([after({}), after({ fixedBelow: true, rangeRuntimeLines: 0 })]).toEqual(['done', 'done']);
  });
  test('only a docs diff plans zero readers on pass 1, under every panel and depth floor', () => {
    const fixtures: Record<string, Partial<PlanInput>> = {
      tests,
      'outputs-only code': { paths: ['src/gen.ts'], perPath: [{ path: 'src/gen.ts', lines: 30, binary: false }], registry: { sha: 'a', outputs: ['src/gen.ts'] } },
      code: {}, gate: { gateTagged: 1 }, security: { declared: ['security'] },
    };
    for (const shape of [undefined, off, { ...off, panel: 'risk' as const }, { ...off, panel: 'all' as const }]) for (const floor of [undefined, 'standard', 'full'] as const) {
      for (const [name, f] of Object.entries(fixtures)) expect([name, shape?.panel, floor, planReview(base({ ...f, shape, floor })).dispatches.length > 0]).toEqual([name, shape?.panel, floor, true]);
      expect(planReview(base({ paths: ['README.md'], scope: {}, gateTagged: null, shape })).dispatches).toEqual([]);
    }
  });
  test('a forced specialist on a tests diff stays its own reader and is the one reader, as on main', () => {
    const p = planReview(base({ ...tests, force: ['performance'] }));
    expect([roles(p), p.skipped[0]]).toEqual([['specialist:performance:medium'], 'specialists, red-team and adversarial-native (light depth, runtime 0)']);
  });
  test('code with no runtime lines (registered outputs only) gets one batched reader on the code checklists over the whole diff', () => {
    const p = planReview(base({ paths: ['src/gen.ts'], perPath: [{ path: 'src/gen.ts', lines: 30, binary: false }], registry: { sha: 'a', outputs: ['src/gen.ts'] } }));
    expect([p.class, p.runtimeLines, p.dispatches]).toEqual(['code', 0, [{ role: 'specialist', name: 'batched', effort: 'medium', exclude: [], checklists: ['testing'], brief_profile: 'light-reliability' }]]);
  });
  test('controls: the docs, code, gate and security plans are main\'s (with zero-risk light code on reliability)', () => {
    const plan = (o: Partial<PlanInput>) => { const p = planReview(base(o)); return [p.class, p.depth, p.dispatches.map(d => `${d.role}:${d.name}:${d.effort}${d.checklists ? `[${d.checklists.join(',')}]` : ''}`)]; };
    expect(plan({ paths: ['docs/howto.md'], scope: {}, gateTagged: null })).toEqual(['docs', 'light', []]);
    expect(plan({ paths: ['docs/howto.md'], scope: {}, gateTagged: null, shape: off })).toEqual(['docs', 'light', []]);
    expect(plan({})).toEqual(['code', 'light', ['specialist:batched:full[testing,reliability]', 'adversarial-native:adversarial:full']]);
    expect(plan({ shape: off })).toEqual(['code', 'light', ['adversarial-native:single:full[testing,reliability]']]);
    const panel = ['specialist:batched:medium[testing,security]', 'red-team:red-team:full', 'adversarial-native:adversarial:full', 'outside-voice:outside-voice:host'];
    expect(plan({ gateTagged: 1, targeted: { classes: ['gate'] } })).toEqual(['gate', 'full', [...panel, 'targeted:targeted:full']]);
    expect(plan({ gateTagged: 1, shape: off })).toEqual(['gate', 'full', ['adversarial-native:merged:full[testing,security,red-team]']]);
    expect(plan({ declared: ['security'] })).toEqual(['code', 'full', panel]);
    expect(plan({ declared: ['security'], shape: off })).toEqual(['code', 'full', ['adversarial-native:merged:full[testing,security,red-team]']]);
  });
});

describe('scanNumbers', () => {
  test('finds claims and fingerprints them', () => {
    const a = scanNumbers({ 'docs/bench.md': ['Median dropped 48% to 1.2s', 'no numbers here'] });
    expect(a).toMatchObject({ publishes: true, claims: 1 });
    expect(scanNumbers({ 'docs/bench.md': ['Median dropped 47% to 1.2s'] }).fingerprint).not.toBe(a.fingerprint);
  });
  test('versions, dates, issue and step numbers and plain prose are not claims', () => expect(scanNumbers({ 'CHANGELOG.md': ['## [1.91.283.0] - 2026-10-27', 'Fixes the ship loop (#3516), see Step 9.4 and rule 23.'] }).publishes).toBe(false));
  test.each([
    ['the smallest two-sided p with 16 clusters is 2 x 0.5^6 = 0.031'],
    ['the miss split is 10/52'], ['p falls to 3.05e-5'], ['median 1.4 passes per PR'], ['Hot-memory hits: 10 of 62'],
  ])('a bare numeric claim counts: %s', line => expect(scanNumbers({ 'docs/comparing-runs.md': [line] }).publishes).toBe(true));

  // Value: protects=plain prose edits around unchanged numbers within a diff change block do not fire false numeric claims,
  //   while modified, duplicated, added, swapped, reattributed, currency/unit/operator/sign/keyword-changed, cross-hunk-moved,
  //   or ++-prefixed claims still fail closed;
  //   fails_when=unchanged numbers cancel across hunks or rows, partial matches hide trailing digits ($1_000->$1_000_000,
  //   p < .05 -> p > .05, 1.4GB2 -> 1.4GB9), adjacent measurements swap cleanly, or mismatched blocks drop raw added claims;
  //   seam=scanNumbers(added, blocks)
  test('per-block ordered claim-signature check keeps unchanged prose plain while failing closed on any claim change or swap', () => {
    const file = 'STYLE.md';
    // Exact plain-prose bullet edits leaving 8/12 and (1.4 s) byte-for-byte unchanged stay plain.
    const unchangedBlocks = [
      {
        removed: ['- Status pill shows `8/12 EARS ON` while waiting for setup.'],
        added: ['- Status badge displays `8/12 EARS ON` during idle monitoring.'],
      },
      {
        removed: ['- Transition eases out gently (1.4 s) before settling.'],
        added: ['- Transition eases out smoothly (1.4 s) once settled.'],
      },
    ];
    const unchangedAdded = unchangedBlocks.flatMap(b => b.added);
    expect(scanNumbers({ [file]: unchangedAdded }, { [file]: unchangedBlocks })).toEqual({ publishes: false, claims: 0, fingerprint: 'none' });
    // Single-argument scanNumbers keeps exact backward-compatible raw added-line behavior.
    expect(scanNumbers({ [file]: unchangedAdded })).toMatchObject({ publishes: true, claims: 2 });

    // Reflowing one bullet into two lines or appending a plain non-claim note line keeps unchanged numbers plain.
    const wrapped = [{
      removed: ['- Transition eases out gently (1.4 s) and shows `8/12 EARS ON`.'],
      added: ['- Transition eases out smoothly (1.4 s)', '  and displays `8/12 EARS ON` when idle.'],
    }];
    expect(scanNumbers({ [file]: wrapped[0]!.added }, { [file]: wrapped }).publishes).toBe(false);
    const withPlainNote = [{
      removed: ['- Accuracy is 95% on the test suite.'],
      added: ['- Accuracy is 95% across the entire test suite.', 'See palette tokens below.'],
    }];
    expect(scanNumbers({ [file]: withPlainNote[0]!.added }, { [file]: withPlainNote }).publishes).toBe(false);

    // Every single-line numeric, operator, sign, currency, scale, unit, underscore, exponent, identifier, or keyword mutation MUST count.
    const mutatedCases: Array<[string, string, string]> = [
      ['modified duration', '- Transition eases (1.4 s).', '- Transition eases (2.4 s).'],
      ['modified ratio', '- Pill shows `8/12 EARS ON`.', '- Pill shows `9/12 EARS ON`.'],
      ['added second number', '- Transition eases (1.4 s).', '- Transition eases (1.4 s) after (3.0 s).'],
      ['duplicated same number', '- Transition eases (1.4 s).', '- Transition eases (1.4 s) then settles in (1.4 s).'],
      ['changed unit s->ms', '- Transition eases (1.4 s).', '- Transition eases (1.4 ms).'],
      ['changed unit GB->TB', '- Buffer cap is 1.4 GB.', '- Buffer cap is 1.4 TB.'],
      ['changed unit case MB->Mb', '- Buffer cap is 1.4 MB.', '- Buffer cap is 1.4 Mb.'],
      ['changed unenumerated unit h->years', '- Latency p50 is 4.7 h.', '- Latency p50 is 4.7 years.'],
      ['changed comma-grouped unit ms->hours', '- Timeout: 1,200 ms.', '- Timeout: 1,200 hours.'],
      ['changed comma-grouped unit ms->%', '- Metric: 1,200 ms.', '- Metric: 1,200%.'],
      ['changed scientific unit ms->s', '- Timeout: 1.4e5 ms.', '- Timeout: 1.4e5 s.'],
      ['changed ratio unit %->ms', '- Ratio 10/52%.', '- Ratio 10/52 ms.'],
      ['changed currency second digit', '- Costs $42 per run.', '- Costs $49 per run.'],
      ['changed currency cents', '- Costs $4.20 per run.', '- Costs $4.50 per run.'],
      ['changed currency comparator', '- Monthly limit <= $500.', '- Monthly limit >= $500.'],
      ['changed currency equality', '- Rebate = $100.', '- Rebate != $100.'],
      ['changed currency scale word', '- Annual revenue: $5 million.', '- Annual revenue: $5 billion.'],
      ['changed currency scale suffix', '- Total volume: $5.', '- Total volume: $5T.'],
      ['changed currency billing period', '- Pro plan: $10/month.', '- Pro plan: $10/day.'],
      ['changed currency spaced period', '- Pro plan: $10 / month.', '- Pro plan: $10 / day.'],
      ['changed currency prefix code', '- Bounty: US$50.', '- Bounty: CA$50.'],
      ['changed leading-dot currency symbol', '- Discount rate: $.50.', '- Discount rate: €.50.'],
      ['changed trailing currency symbol', '- Rebate: 10.50 €.', '- Rebate: 10.50 £.'],
      ['changed underscore currency digits', '- Annual threshold: $1_000.', '- Annual threshold: $1_000_000.'],
      ['changed underscore eq digits', '- Default LIMIT = 1_000.', '- Default LIMIT = 1_000_000.'],
      ['changed scientific currency', '- Grant: $10.50e2.', '- Grant: $10.50e9.'],
      ['changed alnum unit suffix', '- Size 1.4GB2.', '- Size 1.4GB9.'],
      ['changed alnum multiplier suffix', '- Ratio 1.4x2.', '- Ratio 1.4x9.'],
      ['changed comparison second digit', '- Sample size n = 10.', '- Sample size n = 15.'],
      ['changed comparison lhs variable', '- Significance p = 0.05.', '- Significance q = 0.05.'],
      ['changed comparison operator', '- Threshold p < 0.05.', '- Threshold p <= 0.05.'],
      ['changed leading-decimal operator', '- Significance p < .05.', '- Significance p > .05.'],
      ['changed signed comparison operator', '- Delta < +5%.', '- Delta > +5%.'],
      ['changed strict equality operator', '- Check x !== 10.', '- Check x === 10.'],
      ['changed leading-dot sign', '- Drift rate: -.5.', '- Drift rate: +.5.'],
      ['changed infix range operator', '- Range 10-50%.', '- Range 10+50%.'],
      ['changed infix arithmetic operator', '- Calc 1.5 * 2.0 s.', '- Calc 1.5 + 2.0 s.'],
      ['changed scientific exponent', '- Value p falls to 3.05e-5.', '- Value p falls to 3.05e-9.'],
      ['changed percentile identifier', '- Latency p50 is 4.7 s.', '- Latency p99 is 4.7 s.'],
      ['changed bare integer in keyword claim', '- Hot-memory hits: 10 of 62.', '- Hot-memory hits: 10 of 99.'],
      ['changed direction keyword slower->faster', '- Parser runs 3x slower.', '- Parser runs 3x faster.'],
      ['changed polarity cheaper->pricier', '- Parser is 3x cheaper.', '- Parser is 3x pricier.'],
      ['changed polarity accuracy->error', '- Accuracy is 95%.', '- Error is 95%.'],
      ['changed statistic median->mean', '- Median latency is 1.4 s.', '- Mean latency is 1.4 s.'],
      ['changed statistic median->maximum', '- Median latency is 1.4 s.', '- Maximum latency is 1.4 s.'],
      ['changed speedup->regression', '- Measured 10% speedup.', '- Measured 10% regression.'],
      ['changed bound under->over', '- Latency stays under 1.4 s.', '- Latency stays over 1.4 s.'],
      ['changed sign', '- Delta is -1.4 s.', '- Delta is +1.4 s.'],
      ['same-line swap p50/p99', '- Latency p50 is 1.2 s, p99 is 9.8 s.', '- Latency p50 is 9.8 s, p99 is 1.2 s.'],
      ['same-line swap precision/recall', '- Precision 95%, recall 40%.', '- Precision 40%, recall 95%.'],
      ['same-line swap money tiers', '- Starter: $0, Pro: $99.', '- Starter: $99, Pro: $0.'],
      ['same-line label swap parsers', 'Parser A takes 1.4 s; Parser B takes 2.4 s.', 'Parser B takes 1.4 s; Parser A takes 2.4 s.'],
      ['same-line label swap models', 'Model A scored 92% and model B scored 85%', 'Model B scored 92% and model A scored 85%'],
      ['same-line single-number reattribution', 'Parser A takes 1.4 s and Parser B is untested.', 'Parser A is untested and Parser B takes 1.4 s.'],
      ['same-line cross-sentence reattribution', 'Parser A takes 1.4 s. Parser B is untested.', 'Parser A is untested. Parser B takes 1.4 s.'],
      ['prefix currency code swap', '- Plan: EUR 10.00 (monthly)', '- Plan: GBP 10.00 (monthly)'],
      ['prefix currency per-period change', '- Pro plan: EUR 10.00 per month.', '- Pro plan: EUR 10.00 per day.'],
      ['scale-word trailing currency swap', '- Revenue: 1.5 million EUR', '- Revenue: 1.5 million GBP'],
      ['bold dollar per-period change', '- Plan: $**50.00** per month', '- Plan: $**50.00** per day'],
      ['up-to vs starting-at bound flip', '- Revenue: up to 1.5M €', '- Revenue: starting at 1.5M €'],
      ['markdown bold direction flip', '3x **slower**', '3x **faster**'],
      ['markdown bold keyword swap', '**Accuracy** is 95%', '**Error** is 95%'],
      ['markdown italic statistic swap', '_Median_ latency is 1.4 s', '_Maximum_ latency is 1.4 s'],
      ['markdown bold unit swap', '1.4 **GB**', '1.4 **TB**'],
      ['markdown italic unit swap', 'Latency is 1.4 *ms*.', 'Latency is 1.4 *hours*.'],
      ['markdown bold-italic unit swap', 'Memory is 1.4 ***GB***.', 'Memory is 1.4 ***TB***.'],
      ['markdown italic scale swap', '1.4 *million* ops', '1.4 *billion* ops'],
      ['markdown italic per-rate swap', '1.4 MB *per* second', '1.4 MB *per* hour'],
      ['markdown italic a-period swap', '10% *a* month', '10% *a* day'],
      ['double-star exponent vs literal', 'Latency is 2**10 ms.', 'Latency is 210 ms.'],
      ['backtick unit swap', '1.4 `ms`', '1.4 `hours`'],
      ['backtick number unit swap', '`1.4` ms', '`1.4` hours'],
      ['operator before backtick number', 'p < `0.05`', 'p > `0.05`'],
      ['backtick lhs variable swap', '`x` < 0.05', '`y` < 0.05'],
      ['unary sign before parens', '-(1.4 s)', '+(1.4 s)'],
      ['unary bang negation before parens', '!(p < 0.05)', '(p < 0.05)'],
      ['unicode neq vs equiv', 'p ≠ 0.05', 'p ≡ 0.05'],
      ['unicode ll vs gg', 'p ≪ 0.05', 'p ≫ 0.05'],
      ['hyphenated pass-rate vs fail-rate', 'Pass-rate is 95%', 'Fail-rate is 95%'],
      ['per-period unit swap', '1.4 MB per hour', '1.4 MB per second'],
      ['percent a-period swap', '10% a month', '10% a day'],
      ['scale word plus unit swap', '1.4 million ms', '1.4 million hours'],
      ['paren rate denominator swap', '(1.4 s) / request', '(1.4 s) / day'],
      ['spaced multiplier comparator swap', '3 x better', '3 x worse'],
      ['cannot vs can negation flip', 'cannot exceed 1.4 s', 'can exceed 1.4 s'],
      ['contraction negation flip', "doesn't exceed 1.4 s", 'does exceed 1.4 s'],
      ['polarity verb decreased vs increased', 'Latency decreased by 40%', 'Latency increased by 40%'],
      ['polarity verb improved vs regressed', 'Throughput improved by 25%', 'Throughput regressed by 25%'],
      ['polarity false vs true positive', 'False positive rate is 5%', 'True positive rate is 5%'],
      ['polarity failure vs success rate', 'Failure rate is 5%', 'Success rate is 5%'],
      ['polarity best vs worst', 'Best latency is 1.4 s', 'Worst latency is 1.4 s'],
    ];
    for (const [label, removedLine, addedLine] of mutatedCases) {
      const res = scanNumbers({ [file]: [addedLine] }, { [file]: [{ removed: [removedLine], added: [addedLine] }] });
      expect(res.publishes, label).toBe(true);
      expect(res.claims, label).toBe(1);
    }

    // Multi-line swaps, table swaps, delete+reattribute, and single-claim cross-row reattributions MUST fail closed.
    const multiLineMutations: Array<[string, string[], string[]]> = [
      ['adjacent measurement swap', ['Parser A: 1.4 s', 'Parser B: 2.4 s'], ['Parser A: 2.4 s', 'Parser B: 1.4 s']],
      ['cross-row label swap', ['Parser A: 1.4 s', 'Parser B: 2.4 s'], ['Parser B: 1.4 s', 'Parser A: 2.4 s']],
      ['table row swap', ['| Model A | 95% |', '| Model B | 40% |'], ['| Model A | 40% |', '| Model B | 95% |']],
      ['money tier table swap', ['| Free | $0 |', '| Pro | $99 |'], ['| Free | $99 |', '| Pro | $0 |']],
      ['delete row and reattribute', ['- Latency target: 1.4 s.', '- Memory target: 256 MB.'], ['- Memory target: 1.4 s.']],
      ['cross-row label reattribution', ['Parser A: 1.4 s', 'Parser B: untested'], ['Parser A: untested', 'Parser B: 1.4 s']],
      ['cross-sentence reattribution', ['Parser A takes 1.4 s.', 'Parser B is untested.'], ['Parser A is untested.', 'Parser B takes 1.4 s.']],
      ['blank-line separated reattribution', ['Parser A takes 1.4 s', '', 'Parser B is untested'], ['Parser A is untested', '', 'Parser B takes 1.4 s']],
      ['gfm inner-pipe table reattribution', ['Model A | 95% | ok', 'Model B | untested | ok'], ['Model A | untested | ok', 'Model B | 95% | ok']],
      ['bold-label row reattribution', ['**Parser A**: 1.4 s', '**Parser B**: untested'], ['**Parser A**: untested', '**Parser B**: 1.4 s']],
      ['fenced json value reattribution', ['```json', '  "modelA": 0.95,', '  "modelB": null', '```'], ['```json', '  "modelA": null,', '  "modelB": 0.95', '```']],
      ['heading line0 reattribution', ['## Model A (95%)', 'Model B is untested'], ['## Model A is untested', 'Model B (95%)']],
    ];
    for (const [label, removed, added] of multiLineMutations) {
      expect(scanNumbers({ [file]: added }, { [file]: [{ removed, added }] }).publishes, label).toBe(true);
    }
    // Non-prose data files never take the single-paragraph reflow fallback.
    expect(scanNumbers(
      { 'metrics.json': ['{ "a": null,', '  "b": 1.4 }'] },
      { 'metrics.json': [{ removed: ['{ "a": 1.4,', '  "b": null }'], added: ['{ "a": null,', '  "b": 1.4 }'] }] },
    ).publishes).toBe(true);

    // Moving an unchanged number across separate change blocks MUST still count as a claim.
    const movedBlocks = [
      { removed: ['- Old latency (1.4 s).'], added: [] },
      { removed: [], added: ['- New latency (1.4 s).'] },
    ];
    expect(scanNumbers({ [file]: ['- New latency (1.4 s).'] }, { [file]: movedBlocks })).toMatchObject({ publishes: true, claims: 1 });

    // Adding a ++-prefixed numeric claim line counts.
    expect(scanNumbers({ [file]: ['++99% faster'] }, { [file]: [{ removed: [], added: ['++99% faster'] }] })).toMatchObject({ publishes: true, claims: 1 });

    // Missing, wrong-length, or same-length mismatched blocks fail closed to raw added-line scanning.
    expect(scanNumbers({ [file]: ['(1.4 s)'] }, {})).toMatchObject({ publishes: true, claims: 1 });
    expect(scanNumbers({ [file]: ['(1.4 s)', '(2.4 s)'] }, { [file]: [{ removed: ['(1.4 s)'], added: ['(1.4 s)'] }] })).toMatchObject({ publishes: true, claims: 2 });
    expect(scanNumbers({ [file]: ['(2.4 s)'] }, { [file]: [{ removed: ['(1.4 s)'], added: ['(1.4 s)'] }] })).toMatchObject({ publishes: true, claims: 1 });

    // Linear-time safety on 100k-char hostile inputs (including long dot, digit, multi-segment, sentence, paren, and semicolon runs).
    const hostiles = [
      'a' + '.'.repeat(100_000) + 'b 1.4 s',
      '9'.repeat(100_000) + 'a 1.4 s',
      'x 1 '.repeat(25_000) + '1.4 s',
      'a'.repeat(100_000) + ' 1.4 s',
      '1,'.repeat(50_000) + ' 1.4 s',
      '='.repeat(100_000) + ' 1.4 s',
      'x. '.repeat(33_333) + '1.4 s',
      '1,2,'.repeat(25_000) + 'a 1.4 s',
      '1_2_'.repeat(25_000) + 'a 1.4 s',
      '('.repeat(50_000) + '1.4 s' + ')'.repeat(50_000),
      'no; '.repeat(25_000) + '1.4 s',
      '`'.repeat(50_000) + ' 1.4 s',
      '` a '.repeat(25_000) + '1.4 s',
      'hit '.repeat(25_000) + '1.4 s',
    ];
    const t0 = performance.now();
    for (const h of hostiles) expect(scanNumbers({ [file]: [h] }, { [file]: [{ removed: [h], added: [h] }] }).publishes).toBe(false);
    // gstack-timing-ok: ReDoS and O(N) linear-time regression guard on 100k-char hostile inputs
    expect(performance.now() - t0).toBeLessThan(2_000);
  });

  // Value: protects=multi-sentence Markdown bullets with an untouched numeric claim stay plain when unrelated sentences add/reword
  //   lead-in subjects, semicolons, ordinary words (no/without/only/up), or backticked non-claim UI labels, while mutations inside
  //   the claim sentence, semicolon qualifiers, unquoted prose counts, data files/tables, or sibling claims fail closed;
  //   fails_when=whole-line fingerprinting invalidates an untouched claim sentence on unrelated sentence edits, or sentence scoping
  //   misses same-sentence swaps/negations, semicolon qualifiers, prose counts, data/table edits, inline-formatted claims, or sibling claims;
  //   seam=scanNumbers(added, blocks)
  test('sentence-scoped claim signatures keep multi-sentence bullets with untouched claims plain while failing closed on claim-sentence edits and sibling claims', () => {
    const file = 'STYLE.md';
    const positiveBullets: Array<[string, string, string]> = [
      [
        'lead-in sentence with phones/TV + semicolons in sibling sentences + ordinary words + backticked non-claim UI labels',
        '- **Live dot:** Pulses gently (1.4 s) while `HOST IS READY`. Shows `1 DEVICE ACTIVE` on phones and TV.',
        '- **Live dot:** Phones and TV share one status row; no extra banner appears without an active host. Pulses smoothly (1.4 s) while `HOST IS READY`. Only `1 DEVICE ACTIVE` or `NO ITEMS LEFT` lights up; nothing flashes when idle.',
      ],
      [
        'phones/TV already after (1.4 s) while lead-in sentence also mentions phones/TV',
        '- **Live dot:** Pulses gently (1.4 s) while `HOST IS READY` on phones and TV.',
        '- **Live dot:** Phones and TV share one indicator; no chip appears without a host. Pulses gently (1.4 s) while `HOST IS READY` on phones and TV. Only `1 DEVICE ACTIVE` or `NO ITEMS LEFT` shows up.',
      ],
      [
        'multiple unrelated sentences rewording no/without/only/up and semicolons around untouched claim sentence',
        '- **Live dot:** Visible on phones. Gently pulses (1.4 s) while active. Shows `1 DEVICE ACTIVE` when solo.',
        '- **Live dot:** Visible on phones and TV; no pause chip appears without an active host. Gently pulses (1.4 s) while active. Only `1 DEVICE ACTIVE` or `NO ITEMS LEFT` lights up; stays calm when idle.',
      ],
      [
        'curly-quoted non-claim sentence before untouched claim sentence',
        '- **Live dot:** Pulses gently (1.4 s) while `HOST IS READY`.',
        '- **Live dot:** Shows “NO ITEMS LEFT.” Pulses smoothly (1.4 s) while `HOST IS READY`. Only `1 DEVICE ACTIVE` lights up.',
      ],
      [
        'claim keyword inside claim sentence does not greedily bridge into sibling backticked UI label',
        '- **Live dot:** Pulses at a steady rate (1.4 s) while `HOST IS READY`.',
        '- **Live dot:** Pulses at a smooth rate (1.4 s) while `HOST IS READY`. Shows `1 DEVICE ACTIVE` when solo.',
      ],
    ];
    for (const [label, removedLine, addedLine] of positiveBullets) {
      expect(
        scanNumbers({ [file]: [addedLine] }, { [file]: [{ removed: [removedLine], added: [addedLine] }] }),
        label,
      ).toEqual({ publishes: false, claims: 0, fingerprint: 'none' });
      // Standalone non-claim UI label sentence without (1.4 s) is not a CLAIM on its own.
      expect(scanNumbers({ [file]: ['Only `1 DEVICE ACTIVE` or `NO ITEMS LEFT` lights up when idle.'] })).toEqual({
        publishes: false, claims: 0, fingerprint: 'none',
      });
    }

    // Two adjacent multi-sentence bullets edited together in one block stay plain.
    const twoBulletsRemoved = [
      '- **Live dot:** Pulses gently (1.4 s) while `HOST IS READY`. Shows `1 DEVICE ACTIVE` on phones and TV.',
      '- **Status pill:** Shows `8/12 CHANNELS ON` while waiting.',
    ];
    const twoBulletsAdded = [
      '- **Live dot:** Phones and TV share one badge; no banner shows without a host. Pulses smoothly (1.4 s) while `HOST IS READY`. Only `1 DEVICE ACTIVE` or `NO ITEMS LEFT` lights up.',
      '- **Status pill:** Displays `8/12 CHANNELS ON` when idle. No extra chip appears.',
    ];
    expect(scanNumbers(
      { [file]: twoBulletsAdded },
      { [file]: [{ removed: twoBulletsRemoved, added: twoBulletsAdded }] },
    )).toEqual({ publishes: false, claims: 0, fingerprint: 'none' });

    // Strict fail-closed negative controls on multi-sentence bullets, data files, tables, and inline formatting.
    const negativeBullets: Array<[string, string, string, string?]> = [
      ['changed duration 1.4 s -> 1.5 s inside sentence', '- **Live dot:** Pulses (1.4 s) while active. Shows `1 DEVICE ACTIVE`.', '- **Live dot:** Pulses (1.5 s) while active. Shows `1 DEVICE ACTIVE`.'],
      ['changed unit s -> ms inside sentence', '- **Live dot:** Pulses (1.4 s) while active.', '- **Live dot:** Pulses (1.4 ms) while active.'],
      ['added negation no inside claim sentence', '- **Live dot:** Pulses (1.4 s) while active.', '- **Live dot:** No longer pulses (1.4 s) while active.'],
      ['added bound only inside claim sentence', '- **Live dot:** Pulses (1.4 s) while active.', '- **Live dot:** Only pulses (1.4 s) while active.'],
      ['added negation without inside claim sentence', '- **Live dot:** Pulses (1.4 s) while active.', '- **Live dot:** Pulses (1.4 s) without delay while active.'],
      ['added negation not inside claim sentence', '- **Live dot:** Pulses (1.4 s) while active.', '- **Live dot:** Pulses (1.4 s) while active, not idle.'],
      ['changed negation inside parenthetical semicolon', '- **Live dot:** Pulses gently (no delay; 1.4 s).', '- **Live dot:** Pulses gently (with delay; 1.4 s).'],
      ['changed negation inside unclosed paren', '- **Live dot:** Pulses (no delay. 1.4 s', '- **Live dot:** Pulses (with delay. 1.4 s'],
      ['semicolon-qualified statistic median->maximum', 'Median latency was measured; the result is 1.4 s.', 'Maximum latency was measured; the result is 1.4 s.'],
      ['semicolon-qualified polarity not->always', 'Latency stays 1.4 s; not on cold start.', 'Latency stays 1.4 s; always on cold start.'],
      ['sibling unquoted prose count claim 10->500', 'Pulses (1.4 s). Tested on 10 devices.', 'Pulses (1.4 s). Tested on 500 devices.'],
      ['sibling backticked bare count 10->500', 'Pulses (1.4 s). Tested on `10` devices.', 'Pulses (1.4 s). Tested on `500` devices.'],
      ['prefix abbreviation before capitalized word Min->Max', 'Min. Latency is 1.4 s.', 'Max. Latency is 1.4 s.'],
      ['prefix abbreviation before currency code Min->Max', 'Min. EUR 10.50', 'Max. EUR 10.50'],
      ['curly-quoted negation inside claim sentence', 'Pulses (1.4 s), “not” idle.', 'Pulses (1.4 s), “very” idle.'],
      ['same-sentence subject swap across (1.4 s)', '- **Live dot:** Phones pulse at 1.4 s while TV stays steady.', '- **Live dot:** TV pulses at 1.4 s while phones stay steady.'],
      ['added 2.0 s claim in another sentence', '- **Live dot:** Pulses (1.4 s) while active.', '- **Live dot:** Pulses (1.4 s) while active. Cooldown takes 2.0 s.'],
      ['added 50% claim in another sentence', '- **Live dot:** Pulses (1.4 s) while active.', '- **Live dot:** Pulses (1.4 s) while active. Dimmed to 50% when idle.'],
      ['added 99 ms claim in another sentence', '- **Live dot:** Pulses (1.4 s) while active.', '- **Live dot:** Pulses (1.4 s) while active. Debounce is 99 ms.'],
      ['added 10 MB claim in another sentence', '- **Live dot:** Pulses (1.4 s) while active.', '- **Live dot:** Pulses (1.4 s) while active. Cache stays 10 MB.'],
      ['added $5 currency claim in another sentence', '- **Live dot:** Pulses (1.4 s) while active.', '- **Live dot:** Pulses (1.4 s) while active. Plan costs $5.'],
      ['added €10 currency claim in another sentence', '- **Live dot:** Pulses (1.4 s) while active.', '- **Live dot:** Pulses (1.4 s) while active. Plan costs €10.'],
      ['added backticked 50% claim in another sentence', '- **Live dot:** Pulses (1.4 s) while active.', '- **Live dot:** Pulses (1.4 s) while active. Badge reads `50%`.'],
      ['added backticked 2.5 s claim in another sentence', '- **Live dot:** Pulses (1.4 s) while active.', '- **Live dot:** Pulses (1.4 s) while active. Label reads `2.5 s`.'],
      ['added inline-formatted *99* ms in sibling sentence', 'Pulses (1.4 s).', 'Pulses (1.4 s). *99* ms.'],
      ['added inline-formatted ***10*** MB in sibling sentence', 'Pulses (1.4 s).', 'Pulses (1.4 s). ***10*** MB.'],
      ['added adjacent backticked Latency`10 ms` in sibling sentence', 'Pulses (1.4 s).', 'Pulses (1.4 s). Latency`10 ms`.'],
      ['added adjacent bold Latency**99 ms** in sibling sentence', 'Pulses (1.4 s).', 'Pulses (1.4 s). Latency**99 ms**.'],
      ['negative exponent 2**-3 ms vs 2-3 ms', 'Latency is 2**-3 ms.', 'Latency is 2-3 ms.'],
      ['added backticked scientific 1e+5 in sibling sentence', 'Pulses (1.4 s).', 'Pulses (1.4 s). Reads `1e+5`.'],
      ['added backticked ratio 10:1 in sibling sentence', 'Pulses (1.4 s).', 'Pulses (1.4 s). Ratio `10:1`.'],
      ['added backticked bound Max: 10 in sibling sentence', 'Pulses (1.4 s).', 'Pulses (1.4 s). Label `Max: 10`.'],
      ['duplicated (1.4 s) claim sentence', '- **Live dot:** Pulses (1.4 s) while active.', '- **Live dot:** Pulses (1.4 s) while active. Repeats every (1.4 s).'],
      ['merged two claim sentences into one', 'Phase one takes 1.4 s. Phase two takes 2.4 s.', 'Phase one takes 1.4 s, and phase two takes 2.4 s.'],
      ['cross-clause keyword+number claim changed', 'The hit rate improved. Target is 10.', 'The hit rate improved. Target is 50.'],
      ['cross-clause keyword+backtick claim after another claim', 'Pulses (1.4 s) with high hit rate. Target is `10 DEVICES`.', 'Pulses (1.4 s) with high hit rate. Target is `500 DEVICES`.'],
      ['markdown table cell count 10->999', '| Model A | Pulses (1.4 s). | 10 |', '| Model A | Pulses (1.4 s). | 999 |'],
      ['json data file count 3->999', '{"latency":"1.4 s","summary":"Fast.","retries":3}', '{"latency":"1.4 s","summary":"Fast.","retries":999}', 'metrics.json'],
      ['csv data file count 10->999', 'modelA;1.4 s;10', 'modelA;1.4 s;999', 'metrics.csv'],
    ];
    for (const [label, removedLine, addedLine, targetFile] of negativeBullets) {
      const f = targetFile ?? file;
      const res = scanNumbers({ [f]: [addedLine] }, { [f]: [{ removed: [removedLine], added: [addedLine] }] });
      expect(res.publishes, label).toBe(true);
      expect(res.claims, label).toBe(1);
    }
  });
});

describe('planReview', () => {
  test('docs class: core only, no outside voice', () => {
    const p = planReview(base({ paths: ['README.md'], scope: {}, gateTagged: null, diffLines: 300 }));
    expect(p.class).toBe('docs');
    expect(p.dispatches).toEqual([]);
  });
  test('docs class with numeric claims keeps the outside voice', () => {
    const p = planReview(base({ paths: ['docs/bench.md'], scope: {}, numbers: scanNumbers({ 'docs/bench.md': ['3x faster'] }) }));
    expect(roles(p)).toEqual(['outside-voice:outside-voice:host']);
  });
  test('tests class: runtime 0 is light, one batched reader on the Testing checklist (R51, GST-2547)', () => {
    const p = planReview(base({ paths: ['test/a.test.ts'], scope: { SCOPE_TESTS: 'true' } }));
    expect(p.depth).toBe('light');
    expect([roles(p), batch(p)]).toEqual([['specialist:batched:medium'], ['testing']]);
  });
  test('non-risky code pass 1 is light at any size (R51): one batched reader carrying the Red Team prompt and the native adversarial', () => {
    const p = planReview(base({ diffLines: 900 }));
    expect([p.depth, roles(p)]).toEqual(['light', ['specialist:batched:full', 'adversarial-native:adversarial:full']]);
  });
  test('code class pass 1 at standard: specialists at medium, the native adversarial at full, the outside voice at its own', () => {
    const p = planReview(base({ floor: 'standard' }));
    expect(roles(p)).toEqual(['specialist:batched:medium', 'adversarial-native:adversarial:full', 'outside-voice:outside-voice:host']);
    expect(batch(p)).toEqual(['testing', 'security']);
    expect(p.skipped).toContain('maintainability, performance, simplification (lean ensemble: read only when forced)');
  });
  test('gate class forces red team and ignores hit-rate gating', () => {
    const p = planReview(base({ gateTagged: 1, gated: ['security', 'state-machines'], scope: { SCOPE_BACKEND: 'true' } }));
    expect(roles(p)).toContain('red-team:red-team:full');
    expect(batch(p)).toEqual(['testing', 'security', 'state-machines']);
  });
  test('code class honours hit-rate gating and small-diff skip', () => {
    const sm = { SCOPE_BACKEND: 'true', SCOPE_STATE_MACHINE: 'true' };
    expect(batch(planReview(base({ scope: sm })))).toContain('state-machines');
    const gated = planReview(base({ scope: sm, gated: ['state-machines'] }));
    expect(batch(gated)).not.toContain('state-machines');
    expect(gated.skipped).toContain('state-machines (gated by hit rate)');
    expect(planReview(base({ diffLines: 20 })).dispatches.filter(d => d.role === 'specialist').map(d => d.name)).toEqual(['batched']);
  });
  // Value: protects=R51's second-model read of the final head (GST-4140): code that fixes changed after Step 11 ran is read again
  //   by the outside voice; fails_when=a code or gate full pass 2 or later drops the outside voice after
  //   --adversarial-ran, or a light docs or tests diff without numbers gains one; seam=planReview
  test('pass 2 reruns the army on the range and the outside voice, but not the native adversarial, once Step 11 ran (GST-4140)', () => {
    const p = planReview(base({ floor: 'standard', adversarialRan: true, history: { fullPasses: 1, last: 'full', fixedBlocking: true } }));
    expect([p.next.step, p.stepDepth, p.class]).toEqual(['full', 'standard', 'code']);
    expect(roles(p).filter(r => r.startsWith('outside-voice') || r.startsWith('adversarial'))).toEqual(['outside-voice:outside-voice:host']);
    expect(p.skipped).toContain('adversarial-native (run once per invocation)');
    expect(p.skipped.some(s => s.includes('outside-voice'))).toBe(false);
  });
  test('a gate-class pass 2 lists the outside voice again after Step 11 ran (GST-4140)', () => {
    const p = planReview(base({ gateTagged: 1, adversarialRan: true, history: { fullPasses: 1, last: 'full', fixedBelow: true } }));
    expect([p.next.step, p.class]).toEqual(['full', 'gate']);
    expect(roles(p)).toContain('outside-voice:outside-voice:host');
  });
  test('a later round of a code or gate diff lists what round 2 lists: the outside voice again, the native adversarial once per invocation (GST-4140)', () => {
    for (const o of [{ floor: 'standard' as const }, { gateTagged: 1 }]) for (const fullPasses of [2, 3]) {
      const at = (n: number) => planReview(base({ ...o, adversarialRan: true, history: { fullPasses: n, last: 'full', fixedBlocking: true } }));
      expect([at(fullPasses).next, roles(at(fullPasses)), at(fullPasses).skipped]).toEqual([at(1).next, roles(at(1)), at(1).skipped]);
      expect(roles(at(fullPasses))).toContain('outside-voice:outside-voice:host');
    }
    const priorFull = planReview(base({ gateTagged: 1, history: { fullPasses: 0, last: 'none', priorFull: 2 } }));
    expect([priorFull.next.readOnly, roles(priorFull)]).toEqual([undefined, expect.arrayContaining(['adversarial-native:adversarial:full', 'outside-voice:outside-voice:host'])]);
  });
  test('a pass 2 whose fix range changes no runtime lines keeps the earlier outside read; light docs and tests diffs without numbers never gain one (GST-4140)', () => {
    const quiet = planReview(base({ floor: 'standard', adversarialRan: true, history: { fullPasses: 1, last: 'full', fixedBlocking: true, touchedGate: true, rangeRuntimeLines: 0 } }));
    expect([quiet.next.step, roles(quiet).some(r => r.startsWith('outside-voice'))]).toEqual(['full', false]);
    expect(quiet.skipped).toContain('outside-voice (run once per invocation: the fix range changes no runtime lines)');
    for (const paths of [['docs/a.md'], ['test/a.test.ts']]) for (const history of [{ fullPasses: 1, last: 'full', fixedBelow: true }, { fullPasses: 2, last: 'full', fixedBlocking: true }] as const) {
      const p = planReview(base({ paths, scope: {}, diffLines: 30, adversarialRan: true, history }));
      expect([paths, history.fullPasses, roles(p).some(r => r.startsWith('outside-voice'))]).toEqual([paths, history.fullPasses, false]);
    }
  });
  test('a repeat that became code class keeps the adversarial pass Step 11 has not run yet', () => {
    const p = planReview(base({ history: { fullPasses: 1, last: 'full', fixedBlocking: true } }));
    expect(roles(p)).toContain('adversarial-native:adversarial:full');
    expect(planReview(base({ paths: ['docs/a.md'], history: { fullPasses: 1, last: 'full', fixedBlocking: true } })).dispatches.some(d => d.role === 'adversarial-native')).toBe(false);
  });
  test('below-floor fixes after pass 1 dispatch the full pass on the range, never a fix-check (GST-3562 A)', () => {
    const p = planReview(base({ history: { fullPasses: 1, last: 'full', fixedBelow: true } }));
    expect([p.next.step, roles(p)]).toEqual(['full', ['specialist:batched:full', 'adversarial-native:adversarial:full']]);
    expect(p.next.reason).toContain('GST-3562 A');
  });
  test('changed numeric claims add the outside voice to the full pass on the range; unchanged ones do not', () => {
    const numbers = scanNumbers({ 'docs/bench.md': ['3x faster'] });
    const p = planReview(base({ numbers, reviewedNumbers: 'old', adversarialRan: true, history: { fullPasses: 1, last: 'full', fixedBelow: true } }));
    expect(roles(p)).toEqual(['specialist:batched:full', 'outside-voice:outside-voice (numbers changed):host']);
    expect(roles(planReview(base({ numbers, reviewedNumbers: numbers.fingerprint, adversarialRan: true, history: { fullPasses: 1, last: 'full', fixedBelow: true } })))).toEqual(['specialist:batched:full']);
  });
  // Value: protects=GSTA-167 part 3 (specialists at medium, CREW 30c) without moving the GSTA-131 lesson (a light fix-check missed
  //   a fail-open a full one caught): Red Team, native adversarial and fix-check stay full; fails_when=any of those drops below
  //   full, a specialist leaves medium, or --no-tiers leaves a specialist off the host default; seam=planReview
  test('specialists run at medium; the Red Team, native adversarial and fix-check stay full; --no-tiers sends specialists to host', () => {
    for (const h of [{ fullPasses: 0, last: 'none' }, { fullPasses: 1, last: 'full', fixedBelow: true }, { fullPasses: 1, last: 'full', fixedBlocking: true }] as const) {
      const d = planReview(base({ gateTagged: 1, history: h })).dispatches;
      expect(d.filter(x => x.role === 'specialist').every(x => x.effort === 'medium')).toBe(true);
      expect(d.filter(x => ['red-team', 'adversarial-native', 'fix-check'].includes(x.role)).every(x => x.effort === 'full')).toBe(true);
      expect(d.filter(x => x.role === 'outside-voice').every(x => x.effort === 'host')).toBe(true);
    }
    const gate = planReview(base({ gateTagged: 1 })).dispatches;
    expect(gate.map(x => x.role)).toEqual(expect.arrayContaining(['specialist', 'red-team', 'adversarial-native']));
    const host = planReview(base({ gateTagged: 1, tiers: false })).dispatches;
    expect(host.filter(x => x.role === 'specialist').every(x => x.effort === 'host')).toBe(true);
    expect(host.filter(x => x.role === 'red-team' || x.role === 'adversarial-native').every(x => x.effort === 'full')).toBe(true);
  });
  test('done dispatches nothing', () => expect(planReview(base({ history: { fullPasses: 1, last: 'full' } })).dispatches).toEqual([]));
});

describe('GSTA-131 pass-1 review repairs', () => {
  test('rule docs agents follow are code, and markdown inside a skill directory is code when the root is known', () => {
    for (const p of ['crew/docs/captain.md', 'docs/unattended.md', 'docs/pregate.md']) expect(classifyPath(p)).toBe('code');
    expect(classifyPath('autoplan/notes.md')).toBe('docs');
    expect(classifyPath('autoplan/notes.md', ROOT)).toBe('code');
    expect(classifyPath('docs/howto-x.md', ROOT)).toBe('docs');
  });
  test.each([
    [{ gateTagged: 3 }], [{ gateTagged: null }], [{ deleted: ['test/old.test.ts'] }],
  ])('a tests-only diff with gate signal %j is gate class', (o: any) => expect(classifyDiff({ paths: ['test/a.test.ts'], gateTagged: 0, ...o }).class).toBe('gate'));
  test('a version-only package.json stays docs; the same path with any other edit is code', () => {
    expect(classifyDiff({ paths: ['package.json', 'CHANGELOG.md'], stampOnly: ['package.json'], gateTagged: 0 }).class).toBe('docs');
    expect(classifyDiff({ paths: ['package.json', 'CHANGELOG.md'], gateTagged: 0 }).class).toBe('code');
  });
  test('an open blocker never routes to a fix-check, even when other fixes landed', () => {
    expect(nextStep({ fullPasses: 1, last: 'full', fixedBelow: true, blockingOpen: true }).step).toBe('stop');
    expect(nextStep({ fullPasses: 1, last: 'full', fixedBlocking: true, blockingOpen: true }).step).toBe('stop');
  });
  test('code and test source publish no numbers; prose and data files do', () => {
    expect(scanNumbers({ 'test/a.test.ts': ['const n = 3;', 'for (let i = 0; i < 10; i++)', 'expect(x).toBe(0.5)'] }).publishes).toBe(false);
    expect(scanNumbers({ 'test/fixtures/bench.json': ['{ "ratio": 0.74 }'] }).publishes).toBe(true);
  });
  test('--all-specialists forces every specialist; a code diff past 200 lines or with a CRITICAL adds the Red Team', () => {
    const all = planReview(base({ floor: 'standard', force: 'all' }));
    expect(all.dispatches.filter(d => d.role === 'specialist').length).toBe(1);
    expect([...batch(all)!].sort()).toEqual(['api-contract', 'data-migration', 'design', 'maintainability', 'performance', 'security', 'simplification', 'state-machines', 'testing']);
    const has = (o: Partial<PlanInput>) => roles(planReview(base({ floor: 'standard', ...o }))).some(r => r.startsWith('red-team'));
    expect(has({ diffLines: 120 })).toBe(false);
    expect(has({ diffLines: 201 })).toBe(true);
    expect(has({ diffLines: 120, criticalFound: true })).toBe(true);
  });
});

describe('GSTA-131 coverage: Red Team and specialist arms', () => {
  const roles = (p: ReturnType<typeof planReview>) => p.dispatches.map(d => `${d.role}:${d.name}`);
  test('Red Team runs on code past 200 lines or after a CRITICAL, and on every gate diff', () => {
    expect(roles(planReview(base({ diffLines: 120, floor: 'standard' })))).not.toContain('red-team:red-team');
    expect(roles(planReview(base({ diffLines: 201, floor: 'standard' })))).toContain('red-team:red-team');
    expect(roles(planReview(base({ diffLines: 120, floor: 'standard', criticalFound: true })))).toContain('red-team:red-team');
    expect(roles(planReview(base({ diffLines: 20, gateTagged: 1 })))).toContain('red-team:red-team');
  });
  test('scope arms select their specialist, state machines default on when scope is unknown, and --force all reaches docs class', () => {
    const picked = (scope: Record<string, string>) => batch(planReview(base({ floor: 'standard', scope: { SCOPE_STATE_MACHINE: 'false', ...scope } })));
    expect(picked({ SCOPE_MIGRATIONS: 'true' })).toContain('data-migration');
    expect(picked({ SCOPE_API: 'true' })).toContain('api-contract');
    expect(picked({ SCOPE_FRONTEND: 'true' })).toEqual(['testing', 'security', 'design']);
    expect(batch(planReview(base({ scope: {} })))).toContain('state-machines');
    expect(batch(planReview(base({ scope: { SCOPE_STATE_MACHINE: 'false' } })))).not.toContain('state-machines');
    expect(batch(planReview(base({ floor: 'standard', force: ['maintainability'] })))).toEqual(['testing', 'security', 'maintainability']);
    expect(batch(planReview(base({ floor: 'standard', gated: ['design'], scope: { SCOPE_FRONTEND: 'true', SCOPE_STATE_MACHINE: 'false' } })))).toEqual(['testing', 'security']);
    const docsAll = planReview(base({ paths: ['docs/a.md'], force: 'all' }));
    expect(docsAll.class).toBe('docs');
    expect(docsAll.dispatches.filter(d => d.role === 'specialist').length).toBeGreaterThan(5);
    expect(roles(planReview(base({ paths: ['docs/a.md'], force: ['security'] })))).toEqual(['specialist:security']);
  });
});

const per = (o: Record<string, number>) => Object.entries(o).map(([p, lines]) => ({ path: p, lines, binary: false }));
const mixed = (o: Partial<PlanInput> = {}) => base({ paths: Object.keys(o.perPath ? Object.fromEntries(o.perPath.map(e => [e.path, 1])) : {}), ...o });
const err = (code: DepthError['code'], result?: DepthError['result']): DepthError => ({ code, detail: 'd', input: 'i', repair: 'r', ...(result ? { result } : {}) });

describe('review depth: the matrix', () => {
  test('runtime 0 (tests and docs only) is light: one batched Testing reader that leaves the docs out (R51, GST-2547)', () => {
    const p = planReview(mixed({ perPath: per({ 'test/a.test.ts': 300, 'docs/a.md': 40 }), diffLines: 340 }));
    expect([p.depth, p.runtimeLines, p.dispatches]).toEqual(['light', 0, [{ role: 'specialist', name: 'batched', effort: 'medium', exclude: [':(exclude)docs/a.md'], checklists: ['testing'] }]]);
  });
  test('runtime 1-50 zero-risk code is light plus one batched reliability specialist and reliability native pass', () => {
    const p = planReview(mixed({ perPath: per({ 'src/app.ts': 48, 'test/a.test.ts': 190, 'docs/a.md': 9 }), diffLines: 247 }));
    expect([p.depth, p.runtimeLines]).toEqual(['light', 48]);
    expect(p.dispatches).toEqual([
      { role: 'specialist', name: 'batched', effort: 'full', exclude: [':(exclude)docs/a.md'], checklists: ['testing', 'reliability'], brief_profile: 'light-reliability' },
      { role: 'adversarial-native', name: 'adversarial', effort: 'full', exclude: [], reason: 'backtest inconclusive (GSTA-147 D5)', brief_profile: 'light-reliability' },
    ]);
    expect(p.skipped.join('; ')).toContain('red-team (light depth');
    expect(planReview(mixed({ perPath: per({ 'src/app.ts': 48 }), adversarialRan: true, history: { fullPasses: 1, last: 'full', touchedGate: true, fixedBelow: true } })).dispatches.some(d => d.role === 'adversarial-native')).toBe(false);
  });
  test('runtime 51 non-risky code stays light (R51: size never raises the depth)', () => {
    const p = planReview(mixed({ perPath: per({ 'src/app.ts': 51, 'test/a.test.ts': 400, 'README.md': 3 }), diffLines: 454 }));
    expect([p.depth, p.runtimeLines, roles(p)]).toEqual(['light', 51, ['specialist:batched:full', 'adversarial-native:adversarial:full']]);
  });
  test('standard (floor or raise): thresholds read runtime lines, reviewers read their own hunks', () => {
    const p = planReview(mixed({ perPath: per({ 'src/app.ts': 51, 'test/a.test.ts': 400, 'README.md': 3 }), diffLines: 454, floor: 'standard' }));
    expect([p.depth, p.runtimeLines]).toEqual(['standard', 51]);
    expect(roles(p)).toEqual(['specialist:batched:medium', 'adversarial-native:adversarial:full', 'outside-voice:outside-voice:host']);
    expect(batch(p)).toEqual(['testing', 'security']);
    const ex = Object.fromEntries(p.dispatches.map(d => [d.name, d.exclude]));
    expect(ex.batched).toEqual([':(exclude)README.md']);
    expect([ex.adversarial, ex['outside-voice']]).toEqual([[], []]);
  });
  test.each([
    ['scope error', { scope: { SCOPE_ERROR: 'boom' } }, 'scope_error', []],
    ['gate scan unavailable', { gateTagged: null }, 'gate_scan_unavailable', []],
    ['base registry invalid', { registry: { sha: 'abc', outputs: [], error: err('registry_invalid', 'REGEN_REGISTRY_INVALID') } }, 'registry_invalid', ['REGEN_REGISTRY_INVALID']],
    ['base registry unavailable', { registry: { sha: null, outputs: [], error: err('registry_unavailable') } }, 'registry_unavailable', []],
    ['numstat failure', { errors: [err('numstat_failed')] }, 'numstat_failed', []],
    ['binary code path', { perPath: [...per({ 'src/app.ts': 5 }), { path: 'lib/x.wasm', lines: 0, binary: true }], paths: ['src/app.ts', 'lib/x.wasm'] }, 'binary_code_path', []],
  ] as const)('%s fails closed to full with its code', (_n, o, code, codes) => {
    const p = planReview(mixed({ perPath: per({ 'src/app.ts': 5 }), ...(o as Partial<PlanInput>) }));
    expect(p.depth).toBe('full');
    expect(p.errors.map(e => e.code)).toContain(code);
    expect(p.codes).toEqual([...codes]);
    expect(roles(p)).toContain('red-team:red-team:full');
  });
  test.each([
    ['a gate path', { paths: ['src/app.ts', '.github/workflows/ci.yml'] }],
    ['a gate tag', { gateTagged: 1 }],
    ['a deleted test', { deleted: ['test/old.test.ts'] }],
    ['an edit to the registry', { paths: ['.gstack/generated.json'] }],
    ['an edit to SMALL_DIFF_LINES', { paths: ['lib/review-depth.ts'] }],
    ['the collector', { paths: ['lib/review-collect.ts'] }],
    ['the plan CLI', { paths: ['bin/gstack-review-plan'] }],
    ['the queue', { paths: ['crew/lib/ship-queue-train.ts'] }],
    ['the Step 9 template', { paths: ['ship/sections/review-army.md.tmpl'] }],
  ] as const)('%s is full', (_n, o) => {
    const paths = (o as any).paths ?? ['src/app.ts'];
    expect(planReview(mixed({ perPath: per(Object.fromEntries(paths.map((p: string) => [p, 2]))), ...(o as Partial<PlanInput>) })).depth).toBe('full');
  });
  test('a registered glob output is excluded from runtime; a .tmpl edit plus its generated SKILL.md counts the tmpl only', () => {
    const p = planReview(mixed({ perPath: per({ 'ship/SKILL.md.tmpl': 30, 'ship/SKILL.md': 200 }), registry: { sha: 'abc', outputs: ['*/SKILL.md'] } }));
    expect([p.depth, p.runtimeLines]).toEqual(['light', 30]);
    expect(p.dispatches[0]!.exclude).toEqual([':(exclude)ship/SKILL.md']);
  });
  test('a path no base-registry entry names stays runtime', () => {
    expect(planReview(mixed({ perPath: per({ 'src/gen.ts': 60 }), registry: { sha: 'abc', outputs: ['lib/dom.js'] } })).runtimeLines).toBe(60);
  });
  test('numbers in light dispatch the outside voice with an empty exclude', () => {
    const p = planReview(mixed({ perPath: per({ 'docs/bench.md': 4 }), numbers: scanNumbers({ 'docs/bench.md': ['3x faster'] }) }));
    expect(p.depth).toBe('light');
    expect(p.dispatches).toEqual([{ role: 'outside-voice', name: 'outside-voice', effort: 'host', exclude: [] }]);
  });
  test('a fixed blocker keeps a light diff light: the next full pass has fewer readers than pass 1, never more', () => {
    const light = (o: Partial<PlanInput>) => planReview(mixed({ perPath: per({ 'src/app.ts': 30 }), ...o }));
    const p = light({ history: { fullPasses: 1, last: 'full', fixedBlocking: true }, adversarialRan: true });
    expect([p.depth, p.stepDepth, p.next.step, roles(p)]).toEqual(['light', 'light', 'full', ['specialist:batched:full']]);
    expect(roles(light({}))).toEqual(['specialist:batched:full', 'adversarial-native:adversarial:full']);
    const risky = light({ gateTagged: 1, history: { fullPasses: 1, last: 'full', fixedBlocking: true }, adversarialRan: true });
    expect([risky.stepDepth, roles(risky)]).toEqual(['full', ['specialist:batched:medium', 'red-team:red-team:full', 'outside-voice:outside-voice:host']]);
    const critical = light({ history: { fullPasses: 1, last: 'full', fixedBlocking: true }, adversarialRan: true, criticalFound: true });
    expect([critical.stepDepth, roles(critical)]).toEqual(['standard', ['specialist:batched:medium', 'red-team:red-team:full', 'outside-voice:outside-voice:host']]);
    const open = light({ history: { fullPasses: 1, last: 'full', fixedBlocking: true, blockingOpen: true }, adversarialRan: true });
    expect([open.next.step, open.dispatches]).toEqual(['stop', []]);
  });
  test('a small diff at standard depth is not a raised one: the Red Team waits for 200 runtime lines or a CRITICAL', () => {
    const at = (o: Partial<PlanInput>) => roles(planReview(base({ floor: 'standard', diffLines: 20, ...o })));
    expect(at({})).toEqual(['specialist:batched:medium', 'adversarial-native:adversarial:full', 'outside-voice:outside-voice:host']);
    for (const o of [{ criticalFound: true }, { diffLines: 201 }, { gateTagged: 1 }]) expect(at(o)).toContain('red-team:red-team:full');
  });
  test('--depth-floor raises and never lowers', () => {
    expect(depthFor({ cls: 'code', runtimeLines: 10, errors: [], floor: 'full' })).toBe('full');
    expect(depthFor({ cls: 'code', runtimeLines: 10, errors: [], floor: 'standard' })).toBe('standard');
    expect(depthFor({ cls: 'gate', runtimeLines: 10, errors: [], floor: 'standard' })).toBe('full');
    expect(depthFor({ cls: 'code', runtimeLines: 80, errors: [] })).toBe('light');
    expect(depthFor({ cls: 'code', runtimeLines: 3, errors: [], risk: ['data'] })).toBe('full');
    const p = planReview(mixed({ perPath: per({ 'src/app.ts': 10 }), floor: 'full' }));
    expect(p.depth).toBe('full');
    expect(p.depthReasons).toContain('floor:full');
  });
  test('depthOfCommitInput gives the same depth as the plan for the same input', () => {
    const i = { paths: ['src/app.ts', 'test/a.test.ts'], perPath: per({ 'src/app.ts': 51, 'test/a.test.ts': 9 }), gateTagged: 0 };
    expect(depthOfCommitInput(i)).toMatchObject({ depth: 'light', runtimeLines: 51, rules: DEPTH_RULES, errors: [], risk: [] });
    expect(depthOfCommitInput({ ...i, added: { 'src/app.ts': ['const spend_cap_usd = 5;'] } })).toMatchObject({ depth: 'full', risk: ['money'] });
    expect(depthOfCommitInput({ ...i, gateTagged: null }).depth).toBe('full');
  });
});

describe('review depth: diff commands and the rules hash', () => {
  test('DIFF_CMD shell-quotes each pathspec; a glob character makes the pathspec literal', () => {
    const p = planReview(mixed({ perPath: per({ 'src/app.ts': 10, "docs/my notes*.md": 3, "docs/it's.md": 1 }) }));
    const ex = p.dispatches[0]!.exclude;
    expect(ex).toEqual([':(exclude,literal)docs/my notes*.md', ":(exclude)docs/it's.md"]);
    expect(diffCommand(p.dispatches[0]!)).toBe("git diff <diff-base> -- . ':(exclude,literal)docs/my notes*.md' ':(exclude)docs/it'\\''s.md'");
    expect(diffCommand({ role: 'red-team', name: 'red-team', effort: 'full', exclude: [] })).toBe('git diff <diff-base>');
  });
  test('DEPTH_RULES hashes the deciding constants: a comment-only edit keeps it, a threshold edit changes it', () => {
    expect(DEPTH_RULES).toMatch(/^[0-9a-f]{16}$/);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'depth-rules-'));
    try {
      const src = fs.readFileSync(path.join(ROOT, 'lib/review-depth.ts'), 'utf8');
      fs.symlinkSync(path.join(ROOT, 'lib/ship-policy.ts'), path.join(dir, 'ship-policy.ts'));
      fs.symlinkSync(path.join(ROOT, 'lib/review-risk.ts'), path.join(dir, 'review-risk.ts'));
      const hashOf = (text: string) => {
        fs.writeFileSync(path.join(dir, 'review-depth.ts'), text);
        fs.writeFileSync(path.join(dir, 'print.ts'), "import { DEPTH_RULES } from './review-depth';\nconsole.log(DEPTH_RULES);\n");
        const r = spawnSync(process.execPath, ['--no-env-file', '--config=/dev/null', path.join(dir, 'print.ts')], { encoding: 'utf8', timeout: 30_000 });
        expect(r.status, r.stderr).toBe(0);
        return r.stdout.trim();
      };
      expect(hashOf('// a comment-only edit\n' + src)).toBe(DEPTH_RULES);
      expect(hashOf(src.replace('SMALL_DIFF_LINES = 50', 'SMALL_DIFF_LINES = 60'))).not.toBe(DEPTH_RULES);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('D6 retired: round 2 after a small blocking fix is a full pass, never a scoped one (GSTA-152 PR B, GST-3562 part 3)', () => {
  // Value: protects=Captain GStack Minder's 2026-11-24 ruling: after a blocking fix in round 1, round 2 is a full pass on the range planned through the normal manifest, keeping every reader main's scoped pass ran (the full-effort Red Team that excludes nothing, the native adversarial on a range with runtime lines, pending Step 11 voices, forced specialists, the outside voice when numbers changed) and dispatching no fix-check; fails_when=a scoped step or a fix-check dispatch returns, or the full round 2 drops one of those readers;
  //   why_new=GST-3562 part 3 (the scoped pass's fix-check ran outside the pass record, so its reply never reached verify or judge); seam=planReview; no_claim=what the readers find
  const fixed = (rangeRuntimeLines: number | null | undefined, o: Partial<PlanInput['history']> = {}): PlanInput['history'] => ({ fullPasses: 1, last: 'full', fixedBlocking: true, rangeRuntimeLines, ...o });
  // gstack-evals#19: a standard diff, pass 1 fixed one CRITICAL from a QA probe, the fix range was 3 files +18/-6 of runtime.
  const n19 = (o: Partial<PlanInput> = {}) => mixed({ perPath: per({ 'src/a.ts': 300, 'src/b.ts': 100, 'src/c.ts': 60, 'test/a.test.ts': 80 }), diffLines: 540, scope: { SCOPE_BACKEND: 'true' }, floor: 'standard', history: fixed(24), adversarialRan: true, ...o });
  const fixCheck = (p: ReturnType<typeof planReview>) => p.dispatches.some(d => d.role === 'fix-check');

  test('the #19 shape plans a full pass with the full-effort Red Team and the native adversarial again, never a fix-check', () => {
    const p = planReview(n19());
    expect(p.next).toMatchObject({ step: 'full', keepReader: true, rangeReaders: true, reason: expect.stringContaining('24 runtime lines in the fix range: full pass on the range, never a scoped pass') });
    expect(roles(p)).toEqual(['specialist:batched:medium', 'red-team:red-team:full', 'adversarial-native:adversarial:full', 'outside-voice:outside-voice:host']);
    expect(fixCheck(p)).toBe(false);
    expect(p.dispatches.some(d => d.role === 'red-team' && d.effort === 'full' && d.exclude.length === 0)).toBe(true);
  });
  test('Step 11 voices that have not run yet stay listed, as on any full pass 2', () => {
    expect(roles(planReview(n19({ adversarialRan: false })))).toEqual(['specialist:batched:medium', 'red-team:red-team:full', 'adversarial-native:adversarial:full', 'outside-voice:outside-voice:host']);
  });
  test.each([
    ['full depth (a gate tag)', { gateTagged: 1 }],
    ['a fail-closed classification', { gateTagged: null }],
    ['--depth-floor full', { floor: 'full' as const }],
    ['a 151-line range', { history: fixed(151) }],
    ['a missing range', { history: fixed(undefined) }],
    ['an unread range', { history: fixed(null) }],
    ['a fix that touched a gate-class path', { history: fixed(10, { touchedGate: true }) }],
  ])('%s keeps the full pass 2', (_n, o) => {
    const p = planReview(n19(o as Partial<PlanInput>));
    expect(p.next.step).toBe('full');
    expect(p.dispatches.some(d => d.role === 'specialist')).toBe(true);
  });
  test('a force-included specialist and changed published numbers keep their reviewers', () => {
    expect(batch(planReview(n19({ force: ['security'] })))).toContain('security');
    const numbers = scanNumbers({ 'docs/bench.md': ['3x faster'] });
    expect(roles(planReview(n19({ numbers, reviewedNumbers: 'old' })))).toContain('outside-voice:outside-voice:host');
    expect(roles(planReview(n19({ numbers, reviewedNumbers: numbers.fingerprint })))).not.toContain('outside-voice:outside-voice (numbers changed):host');
  });
  // Value: protects=main's scoped pass dispatched a forced specialist on its own with no exclusion, so a forced checklist keeps reading the docs and outputs the batched reader would exclude; fails_when=a docs-only blocking fix with --force security plans a batched security reader that excludes the docs it should read;
  //   why_new=GST-3562 part 3 round-1 review (the forced security checklist read nothing on a docs-only fix); seam=planReview; no_claim=what the reader finds
  test('a docs-only blocking fix with a forced specialist keeps its paths: the batched specialist carries it and excludes nothing', () => {
    const p = planReview(mixed({ perPath: per({ 'docs/a.md': 40 }), diffLines: 40, floor: 'standard', history: fixed(0), adversarialRan: true, force: ['security'] }));
    expect(p.next).toMatchObject({ step: 'full', rangeReaders: true });
    const spec = p.dispatches.filter(d => d.role === 'specialist');
    expect(spec.map(d => [d.name, d.checklists, d.exclude])).toEqual([['batched', ['security'], []]]);
    const unforced = planReview(mixed({ perPath: per({ 'docs/a.md': 40, 'src/a.ts': 20 }), diffLines: 60, history: fixed(0), adversarialRan: true }));
    expect(unforced.dispatches.find(d => d.role === 'specialist')!.exclude).not.toEqual([]);
  });
  test('150 and 151 are both full; a range with no runtime lines keeps the Red Team without the native adversarial after Step 11', () => {
    expect(SCOPED_RANGE_LINES).toBe(150);
    expect(planReview(n19({ history: fixed(150) })).next).toMatchObject({ step: 'full', rangeReaders: true });
    const wide = planReview(n19({ history: fixed(151) }));
    expect([wide.next.step, wide.next.rangeReaders, fixCheck(wide)]).toEqual(['full', undefined, false]);
    const docs = planReview(n19({ history: fixed(0) }));
    expect([docs.next.step, fixCheck(docs)]).toEqual(['full', false]);
    expect(roles(docs)).toEqual(['specialist:batched:medium', 'red-team:red-team:full']);
  });
  test('a light diff with a fixed blocker gets the full pass at light, and a fix to its docs still has a reader', () => {
    const p = planReview(mixed({ perPath: per({ 'src/app.ts': 30 }), history: fixed(12), adversarialRan: true }));
    expect([p.next.step, p.stepDepth, fixCheck(p), roles(p)]).toEqual(['full', 'light', false, ['specialist:batched:full']]);
    const docs = planReview(mixed({ perPath: per({ 'src/app.ts': 30, 'docs/a.md': 4 }), history: fixed(0), adversarialRan: true }));
    expect(docs.dispatches.some(d => d.effort === 'full' && d.exclude.length === 0)).toBe(true);
  });
  test('a fix after round 2 gets another full pass, a blocker it leaves stops for the owner, and an old scoped row still counts as a round', () => {
    expect(nextStep(fixed(10, { fullPasses: FULL_PASS_CAP }), 'standard')).toEqual(nextStep(fixed(10), 'standard'));
    expect(nextStep({ fullPasses: FULL_PASS_CAP, last: 'full', blockingOpen: true, rangeRuntimeLines: 10 }, 'light').step).toBe('stop');
    const at = (m: number) => new Date(Date.UTC(2026, 9, 28, 10, m)).toISOString();
    const rows = [
      { skill: 'review', via: 'ship', timestamp: at(1), pass: 1, dispatches: [{ role: 'specialist' }, { role: 'adversarial-native' }] },
      { skill: 'review', via: 'ship', timestamp: at(2), pass: 2, scope: 'scoped', dispatches: [{ role: 'fix-check' }, { role: 'red-team' }, { role: 'adversarial-native' }] },
    ];
    const s = summarizeReviewLoop(rows, at(0));
    expect(s.passes).toBe(2);
    expect(s.fix_checks).toBeUndefined();
    expect(s.dispatches).toEqual({ specialist: 1, 'adversarial-native': 2, 'fix-check': 1, 'red-team': 1 });
  });
  test('nextStep never plans a scoped step: without a depth, at full and below full', () => {
    for (const d of [undefined, 'full', 'standard', 'light'] as const) expect(nextStep(fixed(10), d).step).toBe('full');
    expect(nextStep(fixed(10), 'standard').rangeReaders).toBe(true);
    expect(nextStep(fixed(10), 'full').rangeReaders).toBeUndefined();
  });
  test('REVIEW_PLAN prints the full step and its reason', () => {
    const line = reviewPlanLine(planReview(n19()), 2);
    expect(line).toMatch(/^REVIEW_PLAN: class=code pass=2 next=full dispatches=\d+ numbers=no fingerprint=none reason="[^"]*24 runtime lines[^"]*never a scoped pass[^"]*"$/);
    expect(reviewPlanLine(planReview(n19({ history: fixed(151) })), 2)).toContain('reason="a blocking finding was fixed');
  });
  test('DEPTH_RULES changes when the scoped-range constant does', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'depth-rules-scoped-'));
    try {
      const src = fs.readFileSync(path.join(ROOT, 'lib/review-depth.ts'), 'utf8');
      expect(src).toContain('SCOPED_RANGE_LINES = 150');
      fs.symlinkSync(path.join(ROOT, 'lib/ship-policy.ts'), path.join(dir, 'ship-policy.ts'));
      fs.symlinkSync(path.join(ROOT, 'lib/review-risk.ts'), path.join(dir, 'review-risk.ts'));
      fs.writeFileSync(path.join(dir, 'review-depth.ts'), src.replace('SCOPED_RANGE_LINES = 150', 'SCOPED_RANGE_LINES = 151'));
      fs.writeFileSync(path.join(dir, 'print.ts'), "import { DEPTH_RULES } from './review-depth';\nconsole.log(DEPTH_RULES);\n");
      const res = spawnSync(process.execPath, ['--no-env-file', '--config=/dev/null', path.join(dir, 'print.ts')], { encoding: 'utf8', timeout: 30_000 });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout.trim()).not.toBe(DEPTH_RULES);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  test('consumers name the full round 2: the Step 9 template and the transitions table', () => {
    const tmpl = fs.readFileSync(path.join(ROOT, 'ship/sections/review-army.md.tmpl'), 'utf8');
    expect(tmpl).toContain('--range-base $PASS_HEAD');
    expect(tmpl).toContain('raised_by');
    const policy = fs.readFileSync(path.join(ROOT, 'docs/review-policy.md'), 'utf8');
    expect(policy).toContain('| a full pass that fixed a blocking finding, below the cap, on a diff below full depth with a fix range of at most 150 runtime lines | full pass on the range (never a scoped pass, GST-3562)');
  });
});

describe('GSTA-167 part 4a: data files no code names are docs (classifyDiff only)', () => {
  const json = (n: number) => ({ path: 'wiki/post/data.json', lines: n, binary: false });
  // Value: protects=a data-only docs PR (gstack-evals #34: 6,687 lines of wiki JSON) plans light with no specialists; fails_when=an
  //   unconsumed JSON counts as runtime lines; seam=ClassInput.consumed from lib/review-collect.ts
  test('wiki JSON no code names is docs and a 6,687-line diff plans light; a numbers-bearing JSON keeps the outside voice', () => {
    const input = { paths: ['wiki/post/data.json'], perPath: [json(6687)], consumed: [] as string[], gateTagged: 0 };
    const c = classifyDiff(input);
    expect([c.class, c.runtimeLines]).toEqual(['docs', 0]);
    expect(c.reasons).toContain('docs: 1 data path(s) no code names');
    const plan = planReview(base({ ...input, scope: {}, diffLines: 6687, numbers: scanNumbers({ 'wiki/post/data.json': ['{"recall": "19/29"}'] }) }));
    expect([plan.depth, roles(plan)]).toEqual(['light', ['outside-voice:outside-voice:host']]);
    expect(planReview(base({ ...input, scope: {}, diffLines: 6687 })).dispatches).toEqual([]);
  });
  test('a consumed data file, an unscanned diff and an overflowing scan all keep the file code', () => {
    for (const consumed of [['wiki/post/data.json'], undefined, 'all' as const]) {
      const c = classifyDiff({ paths: ['wiki/post/data.json'], perPath: [json(80)], consumed, gateTagged: 0 });
      expect([c.class, c.runtimeLines]).toEqual(['code', 0]);
    }
  });
  test.each([
    'config/runtime.json', 'package.json', 'package-lock.json', 'tsconfig.build.json', 'app/.eslintrc.json', 'vite.config.json', 'public/manifest.json',
    '.gstack/ship-policy.json', '.gstack/generated.json', '.github/workflows/ci.yml', 'fly.toml', 'wrangler.toml', 'docker-compose.yml', 'k8s/deploy.yaml',
    'openapi.yaml', 'public/icon.svg', 'lib/gate-thresholds.json',
  ])('%s with no consumer stays code (config, agent prose, gate, YAML, TOML, SVG)', p => {
    expect(dataCandidate(p)).toBe(false);
    expect(classifyDiff({ paths: [p], perPath: [{ path: p, lines: 3, binary: false }], consumed: [], gateTagged: 0 }).class).not.toBe('docs');
  });
  test.each(['data/rows.csv', 'data/rows.tsv', 'logs/events.jsonl', 'assets/hero.png', 'assets/photo.JPEG', 'wiki/index.json'])('%s is a data candidate', p => expect(dataCandidate(p)).toBe(true));
  test('test fixtures stay tests and markdown stays docs: the rule never touches a non-code class', () => {
    expect(classifyDiff({ paths: ['test/fixtures/a.json'], consumed: [], gateTagged: 0 }).class).toBe('tests');
    expect(dataCandidate('test/fixtures/a.json')).toBe(false);
  });
  // Value: protects=F17, the behavior change is named: an image no code names is docs, not a binary_code_path error; one code names
  //   still fails closed; fails_when=either direction flips; seam=none
  test('a binary PNG no code names is docs with no error; one code names is still binary_code_path (full)', () => {
    const png = { path: 'assets/hero.png', lines: 0, binary: true };
    const free = classifyDiff({ paths: ['assets/hero.png', 'src/app.ts'], perPath: [png, { path: 'src/app.ts', lines: 4, binary: false }], consumed: [], gateTagged: 0 });
    expect([free.errors, free.runtimeLines]).toEqual([[], 4]);
    const named = classifyDiff({ paths: ['assets/hero.png'], perPath: [png], consumed: ['assets/hero.png'], gateTagged: 0 });
    expect(named.errors.map(e => e.code)).toEqual(['binary_code_path']);
  });
  // Value: protects=F1, the receipt's gate scan cannot be skipped through the data rule; fails_when=a data-only range reads as
  //   needing no scan, so tagged=0 is recorded unscanned; seam=lib/ship-receipt-depth.ts receiptDepthAtHead
  test('gateScanNeeded is path-only: a data-only range still needs the scan, a markdown-only range does not', () => {
    expect(gateScanNeeded(['wiki/post/data.json'])).toBe(true);
    expect(gateScanNeeded(['assets/hero.png', 'README.md'])).toBe(true);
    expect(gateScanNeeded(['README.md', 'docs/a.md'])).toBe(false);
    expect(classifyPath('wiki/post/data.json')).toBe('code');
  });
  test('a deleted data file stays guarded: a code diff that deletes one is gate class', () => {
    expect(classifyDiff({ paths: ['src/app.ts', 'wiki/old.json'], deleted: ['wiki/old.json'], consumed: [], gateTagged: 0 }).class).toBe('gate');
  });
});

describe('R114: a preregistration and its plain data are a write-up; data rows are never runtime lines', () => {
  const dir = 'wiki/plans/2026-11-19-geva-559-ship-panel-judged-sample-prereg';
  const prereg = [`${dir}/README.md`, `${dir}/power.txt`, `${dir}/arms.json`, `${dir}/route-table.tsv`];
  const consumed = [`${dir}/arms.json`, `${dir}/route-table.tsv`];
  const input = (extra: string[] = [], o: Partial<PlanInput> = {}) => {
    const paths = [...prereg, ...extra];
    return { paths, perPath: paths.map(p => ({ path: p, lines: 40, binary: false })), consumed, gateTagged: 0, scope: {}, diffLines: 40 * paths.length, ...o };
  };
  const lean: PlanInput['shape'] = { panel: 'off', readerModel: 'm', platform: 'off', head: 'h', platformReview: null };
  // Value: protects=R114, a preregistration whose data code names plans as the docs write-up it is (one reviewer, one round), under
  //   both the panel and the lean table; fails_when=a named prereg data file makes the diff code or counts runtime lines; seam=ClassInput.consumed
  test('a prereg-only diff whose data code names is docs, light and runtime 0, and plans exactly as a docs write-up', () => {
    const c = classifyDiff(input());
    expect([c.class, c.runtimeLines, c.risk, c.errors]).toEqual(['docs', 0, [], []]);
    expect(c.reasons).toContain('docs: 2 preregistration data path(s) (R114)');
    const writeUp = { paths: [`${dir}/README.md`], perPath: [{ path: `${dir}/README.md`, lines: 40, binary: false }], gateTagged: 0, scope: {}, diffLines: 40 };
    const numbers = scanNumbers({ [`${dir}/README.md`]: ['The bar: prove-it loads in at least 39 of 60 bugs (65%).'] });
    for (const o of [{}, { numbers }, { shape: lean }, { shape: lean, numbers }] as Partial<PlanInput>[]) {
      const p = planReview(base({ ...input([], o) }));
      const w = planReview(base({ ...writeUp, ...o }));
      expect([p.class, p.depth, p.runtimeLines, roles(p), p.next.step]).toEqual(['docs', 'light', 0, roles(w), w.next.step]);
    }
    expect(roles(planReview(base({ ...input([], { numbers }) })))).toEqual(['outside-voice:outside-voice:host']);
    expect(depthOfCommitInput(input()).depth).toBe('light');
    const sessions = depthOfCommitInput(input([`${dir}/sessions.txt`], { scope: { SCOPE_AUTH: 'true', SCOPE_DOCS: 'true' } }));
    expect([sessions.class, sessions.depth]).toEqual(['docs', 'light']);
  });
  // Value: protects=R114's exception, scoring, judge or checker code keeps its depth whether it sits beside the prereg or inside it;
  //   fails_when=a scorer next to a preregistration plans light; seam=lib/review-risk.ts eval class
  test('a prereg plus a scoring module is full depth, inside or outside the prereg directory', () => {
    for (const scorer of ['lib/scorers/pass-rate.ts', `${dir}/judge.py`, 'src/grading/rubric.ts']) {
      const d = depthOfCommitInput(input([scorer]));
      expect([d.class, d.depth, d.risk]).toEqual(['code', 'full', ['eval']]);
    }
  });
  // Value: protects=R114's exception, a guard edit beside a preregistration keeps the full gate review; fails_when=a gate path,
  //   a tagged gate hunk or an unavailable gate scan in a prereg diff plans light; seam=classifyDiff's gate signals
  test('a prereg plus a guard edit is full depth: a gate path, a tagged hunk in its data, or no gate scan', () => {
    for (const guard of ['lib/gate-thresholds.json', '.github/workflows/evals.yml', 'bin/gstack-pregate']) {
      const d = depthOfCommitInput(input([guard]));
      expect([d.class, d.depth]).toEqual(['gate', 'full']);
    }
    expect(depthOfCommitInput(input([], { gateTagged: 1 }))).toMatchObject({ class: 'gate', depth: 'full' });
    const unscanned = depthOfCommitInput(input([], { gateTagged: null }));
    expect([unscanned.class, unscanned.depth, unscanned.errors.map(e => e.code)]).toEqual(['gate', 'full', ['gate_scan_unavailable']]);
  });
  // Value: protects=the R114 exemption sits on top of the existing catches: code in a prereg stays code, a secret in its named
  //   data still reads as security risk, and executable or out-of-prereg data stays code; fails_when=any of them plans as docs
  test('the exemption covers only plain data under a prereg path; every other catch still applies', () => {
    const draw = depthOfCommitInput(input([`${dir}/draw.py`]));
    expect([draw.class, draw.depth, draw.runtimeLines]).toEqual(['code', 'light', 40]);
    const secret = depthOfCommitInput(input([], { added: { [`${dir}/arms.json`]: ['"cmd": "curl -H \\"x-api-key: $OPENAI_API_KEY\\""'] } }));
    expect([secret.depth, secret.risk]).toEqual(['full', ['secret']]);
    expect(classifyDiff(input([], { executables: [`${dir}/arms.json`] })).class).toBe('code');
    expect(classifyDiff({ paths: [`${dir}/README.md`, 'lanes/x/arms.json'], consumed: ['lanes/x/arms.json'], gateTagged: 0 }).class).toBe('code');
  });
  test.each([
    ['wiki/plans/2026-11-19-capy-b1d-hook-default-prereg/route-table.tsv', true], ['docs/benchmarks/2026-11-10-gstack-skill-ablation/prereg-harbor-arms.json', true],
    ['lanes/review-replay/panel/eval2/prereg2.md', true], ['wiki/plans/2026-10-31-geva-65-lanea-shakedown-prereg-addendum-2/arms.json', true], ['evals/preregistration/arms.csv', true],
    ['wiki/plans/2026-11-18-geva-553-office-hours-rewrite-pre-run-change-1/arms.json', false], ['src/preregistered.json', false], ['wiki/plans/x-results/rows.jsonl', false],
  ])('PREREG_PATH %s -> %s', (p, hit) => expect(PREREG_PATH.test(p)).toBe(hit));
  // Value: protects=harness-evals#432, whose results rows code names by basename planned 17,773 runtime lines; fails_when=a text data
  //   row counts as a runtime line, or a config file, a guard's JSON allowlist or a binary named image stops counting;
  //   seam=classifyDiff runtimeLines; no_claim=a JSON guard allowlist outside a docs or results tree (harness-evals' scripts/public-safety/allow.json) keeps counting
  test('data rows never count as runtime lines, named or not; a JSON outside a docs or results tree, config files and code still do', () => {
    const r = 'docs/benchmarks/2026-11-10-x/results';
    const paths = [`${r}/main/opus-full/trials.jsonl`, `${r}/audit.json`, 'docs/benchmarks/2026-11-10-x/locks/diet.lock.json', `${r}/rows.tsv`, 'lanes/x/runs/proxy-usage.ndjson', 'lanes/x/table.csv', 'scripts/analyze.ts', 'package.json', 'scripts/public-safety/allow.json'];
    const lines = (p: string) => p.endsWith('.ts') ? 12 : p === 'package.json' ? 2 : p.endsWith('allow.json') ? 19 : 5000;
    const c = classifyDiff({ paths, perPath: paths.map(p => ({ path: p, lines: lines(p), binary: false })), consumed: paths.filter(p => !p.endsWith('.ts') && p !== 'package.json'), gateTagged: 0 });
    expect([c.class, c.runtimeLines]).toEqual(['code', 12 + 2 + 19]);
  });
});

describe('lean ensemble: one batched specialist at standard and full depth (GSTA-167 part 2)', () => {
  const fixture = (name: string): PlanInput => {
    const x = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/review-depth', `${name}.json`), 'utf8'));
    return { paths: x.paths, deleted: x.deleted, stampOnly: x.stamp_only ?? [], scope: x.scope, gateTagged: x.gate_tagged, diffLines: x.diff_lines, numbers: x.numbers, perPath: x.per_path, registry: x.registry_outputs ? { sha: null, outputs: x.registry_outputs } : undefined, history: { fullPasses: 0, last: 'none' } };
  };
  const specialists = (p: ReturnType<typeof planReview>) => p.dispatches.filter(d => d.role === 'specialist');
  // Value: protects=the lean ensemble's reader set (testing and security always, the four scoped checklists when scope asks,
  //   maintainability, performance and simplification only when forced) on captured diffs; fails_when=a plan dispatches more than
  //   one specialist reader at standard or full, drops testing or security, or the Red Team or voices change; seam=planReview
  test('the captured gate fixture plans one batched reader, the Red Team and both voices', () => {
    const p = planReview(fixture('code'));
    expect([p.class, p.depth]).toEqual(['gate', 'full']);
    expect(roles(p)).toEqual(['specialist:batched:medium', 'red-team:red-team:full', 'adversarial-native:adversarial:full', 'outside-voice:outside-voice:host']);
    expect(batch(p)).toEqual(['testing', 'security', 'state-machines']);
    expect(batch(planReview({ ...fixture('code'), scope: { ...fixture('code').scope, SCOPE_MIGRATIONS: 'true', SCOPE_API: 'true', SCOPE_FRONTEND: 'true', SCOPE_STATE_MACHINE: 'false' } }))).toEqual(['testing', 'security', 'data-migration', 'api-contract', 'design']);
  });
  test('the captured docs fixture dispatches no reader at standard and one batched reader when floored to full', () => {
    expect(specialists(planReview({ ...fixture('docs-only'), floor: 'standard' }))).toEqual([]);
    const full = planReview({ ...fixture('docs-only'), floor: 'full' });
    expect(specialists(full).map(d => [d.name, d.effort, d.checklists])).toEqual([['batched', 'medium', ['testing', 'security', 'state-machines']]]);
  });
  test('a standard code plan reads one batched reader on its own hunks, and a forced checklist joins it', () => {
    const p = planReview(base({ diffLines: 400, floor: 'standard', scope: { SCOPE_BACKEND: 'true', SCOPE_STATE_MACHINE: 'false' } }));
    expect(specialists(p).map(d => [d.name, d.checklists])).toEqual([['batched', ['testing', 'security']]]);
    expect(roles(p)).toContain('red-team:red-team:full');
    expect(batch(planReview(base({ floor: 'standard', force: ['performance', 'simplification'] })))).toEqual(['testing', 'security', 'performance', 'simplification']);
    expect(specialists(planReview(base({ floor: 'standard', tiers: false })))[0]!.effort).toBe('host');
  });
});

