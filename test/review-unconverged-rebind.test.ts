/**
 * Regression suite for Step 11.5 non-converged Step 9 rebind on light test-only fixes.
 *
 * Covers:
 * - lib/review-depth.ts nextStep / planReview in panel (all) and lean (risk, off) modes,
 *   including below-cap Pass 2 rebind, round-2 / cross-run PR_ROUND_CAP stop, light-reliability
 *   profile preservation, non-code numbersChanged skip accuracy, and converged fast-path preservation.
 * - Deterministic no-loss replay across the full review-plan history grid proving
 *   unconverged unset/false is 100% identical to baseline and unconverged: true never
 *   weakens a step or drops any reader/effort/profile.
 * - Full CLI end-to-end flow: open /ship run -> Pass 1 in <run>/p1 -> test-only Step 9.4
 *   edit -> non-converged Step 9 row (STALE) + CURRENT Step 11 on HEAD -> gstack-review-plan
 *   (both automatic and explicit --step-11-5-rebind) -> Pass 2 in <run>/p2 (leaving p1
 *   untouched and VERIFY: clean) -> converged Step 9 Pass 2 -> gstack-review-read ->
 *   gstack-review-scope summary (passes=2, rounds=2) -> gstack-ship-release finish ->
 *   gstack-ship-receipt write.
 * - Fail-closed --step-11-5-rebind refusals, lean-mode CLI rebind, round-2 cap stop CLI
 *   (including branch round ledger enforcement), converged fast-path CLI control, unflagged
 *   commit refusal preservation, and template/doc contract alignment.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  FULL_PASS_CAP,
  SCOPED_RANGE_LINES,
  nextStep,
  planReview,
  planReviewAt,
  scanNumbers,
  type Depth,
  type Dispatch,
  type History,
  type NextStep,
  type PlanInput,
} from '../lib/review-depth';
import { checkoutTree } from '../lib/review-brief';
import { readShipReviewRows } from '../lib/branch-review-starts';
import { evaluateReviewRun } from '../lib/review-eligibility';
import * as os from 'node:os';
import { extractReceipt } from '../lib/ship-receipt';
import { lineOf, PREFLIGHT, RELEASE, shipFixture, type ShipFx } from './helpers/ship-bin-fixture';

setDefaultTimeout(120_000);

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.dirname(RELEASE);
const PLAN = path.join(BIN, 'gstack-review-plan');
const DISPATCH = path.join(BIN, 'gstack-review-dispatch');
const LOG = path.join(BIN, 'gstack-review-log');
const READ = path.join(BIN, 'gstack-review-read');
const SCOPE = path.join(BIN, 'gstack-review-scope');
const RECEIPT = path.join(BIN, 'gstack-ship-receipt');
const DOCS_CAND = path.join(BIN, 'gstack-docs-candidate');
const CHECKOUT = { GSTACK_LEASE_DIR: '', GSTACK_APPROVALS_MIRROR: '0' };
const LANE = 'tests=printf " 3 pass\n 0 fail\nRan 3 tests across 1 file. [5.00ms]\n"';

const fixtures: ShipFx[] = [];
const fx = (...a: Parameters<typeof shipFixture>) => {
  const f = shipFixture(...a);
  fixtures.push(f);
  return f;
};
afterEach(() => {
  while (fixtures.length) fixtures.pop()!.cleanup();
});

const NONE_NUMBERS = scanNumbers({});
const PUBLISHED_NUMBERS = scanNumbers({ 'docs/bench.md': ['3x faster than baseline (95% vs 32%)'] });
const HEAD_SHA = '1111111111111111111111111111111111111111';

/** Frozen pre-change (origin/main 9ef65e34ab3a) transition table for true baseline no-loss comparison via planReviewAt. */
function preChangeNextStep(h: History, depth?: Depth): NextStep {
  const cap = FULL_PASS_CAP;
  const capFn = (): NextStep => {
    if (h.fullPasses > cap) return { step: 'stop', reason: 'post-readonly' };
    if (!h.fixedBlocking && !h.touchedGate && depth === 'light' && h.rangeRuntimeLines === 0) return { step: 'done', reason: 'cap-light-notes' };
    return { step: 'full', reason: 'readonly', keepReader: true, readOnly: true };
  };
  const inner = (): NextStep => {
    if (h.lean) {
      if (h.last === 'none') return { step: 'full', reason: 'pass1' };
      if (h.blockingOpen) return { step: 'stop', reason: 'open' };
      if (!h.fixedBlocking && !h.fixedBelow && !h.touchedGate) return { step: 'done', reason: 'no-edits' };
      if (depth === 'light' && !h.fixedBlocking && !h.touchedGate && h.rangeRuntimeLines === 0) return { step: 'done', reason: 'light-notes' };
      if (h.fullPasses >= cap) return capFn();
      return { step: 'full', reason: 'lean-r2', keepReader: true };
    }
    if (h.last === 'none') return { step: 'full', reason: 'pass1' };
    const fixed = !!(h.fixedBlocking || h.fixedBelow || h.touchedGate);
    if (h.blockingOpen) return { step: 'stop', reason: 'open' };
    if (!fixed) return { step: 'done', reason: 'no-edits' };
    if (h.fullPasses >= cap) return capFn();
    if (!h.fixedBlocking && !h.touchedGate && depth === 'light' && h.rangeRuntimeLines === 0) return { step: 'done', reason: 'light-notes' };
    if (h.fixedBlocking || h.touchedGate) {
      if (!h.fixedBlocking) return { step: 'full', reason: 'gate' };
      const n = h.rangeRuntimeLines;
      const keep = h.touchedGate || depth === undefined || h.pass1Depth === 'full' || depth === 'full'
        || typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > SCOPED_RANGE_LINES;
      if (keep) return { step: 'full', reason: 'blocking-full' };
      return { step: 'full', reason: 'blocking-range', keepReader: true, rangeReaders: true };
    }
    return { step: 'full', reason: 'below-code', keepReader: true };
  };
  const prCap = (n: NextStep): NextStep => {
    const prior = h.priorFull ?? 0;
    if (prior >= cap) {
      if (h.last === 'none') return n.step === 'full' || n.step === 'scoped' ? { step: 'full', reason: 'prior-ro', keepReader: true, readOnly: true } : n;
      if (n.step === 'done') return n;
      if (h.fixedBelow && !h.fixedBlocking && !h.blockingOpen && !h.touchedGate && n.step !== 'stop') return { step: 'stop', reason: 'prior-fix-ro' };
      if (!h.fixedBlocking && !h.blockingOpen && !h.touchedGate && n.step !== 'stop') return { step: 'done', reason: 'prior-done' };
      return { step: 'stop', reason: 'prior-cap' };
    }
    if (!prior || (n.step !== 'full' && n.step !== 'scoped')) return n;
    const used = prior + h.fullPasses;
    if (used < cap) return n;
    if (h.last !== 'none' && !h.blockingOpen) return used === cap ? { step: 'full', reason: 'prior-ro', keepReader: true, readOnly: true } : { step: 'stop', reason: 'prior-post-ro' };
    return { step: 'stop', reason: 'prior-stop' };
  };
  const n = prCap(inner());
  if (!h.gate || h.adversarialRan || (n.step !== 'stop' && n.step !== 'done')) return n;
  if (n.step === 'done') return { step: 'voices', reason: 'gate-voices', thenDone: true };
  return { step: 'voices', reason: 'gate-voices' };
}

function lightCodeInput(
  history: History,
  overrides: Partial<PlanInput> = {},
): PlanInput {
  return {
    paths: ['src/app.ts', 'test/app.test.ts'],
    perPath: [
      { path: 'src/app.ts', lines: 10, binary: false },
      { path: 'test/app.test.ts', lines: 12, binary: false },
    ],
    diffLines: 22,
    scope: {},
    gateTagged: 0,
    numbers: NONE_NUMBERS,
    history,
    ...overrides,
  };
}

function rolesOf(dispatches: readonly Dispatch[]): string[] {
  return dispatches.map(d => `${d.role}:${d.name}:${d.effort}`);
}

function planSignature(p: ReturnType<typeof planReview>) {
  return {
    class: p.class,
    depth: p.depth,
    stepDepth: p.stepDepth,
    mode: p.mode,
    step: p.next.step,
    readOnly: !!p.next.readOnly,
    thenDone: !!p.next.thenDone,
    dispatches: p.dispatches.map(d => ({
      role: d.role,
      name: d.name,
      effort: d.effort,
      exclude: d.exclude,
      checklists: d.checklists ?? null,
      classes: d.classes ?? null,
      brief_profile: d.brief_profile ?? null,
    })),
  };
}

function completePass(f: ShipFx, passDir: string, findingsByReader: Record<string, string> = {}) {
  const manifestPath = path.join(passDir, 'pass-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const ledger = manifest.ledger as string;
  const tree = checkoutTree(f.work);
  const merged = path.join(passDir, 'merged.jsonl');
  const judged = path.join(passDir, 'judged.jsonl');
  const judgedLines: string[] = [];

  for (const r of manifest.readers as Array<{ reader: string; role?: string; name?: string; file?: string }>) {
    if (!r.role || !r.file) continue;
    const nameArgs = r.name ? ['--name', r.name] : [];
    const sent = f.run(DISPATCH, ['sent', '--ledger', ledger, '--role', r.role, ...nameArgs, '--sent', r.file], CHECKOUT);
    expect(sent.status, sent.stdout + sent.stderr).toBe(0);
    const outPath = path.join(passDir, `${r.reader.replace(/[^A-Za-z0-9_.-]+/g, '_')}.out`);
    const body = findingsByReader[r.reader] ?? `REVIEWED_TREE: ${tree}\nNO FINDINGS\n`;
    fs.writeFileSync(outPath, body);
    const col = f.run(DISPATCH, ['collect', '--ledger', ledger, '--role', r.role, ...nameArgs, '--output', outPath, '--merged', merged], CHECKOUT);
    expect(col.status, col.stdout + col.stderr).toBe(0);
  }
  if (fs.existsSync(merged)) {
    const lines = fs.readFileSync(merged, 'utf8').split('\n').filter(Boolean);
    for (const raw of lines) {
      const row = JSON.parse(raw);
      judgedLines.push(JSON.stringify({ id: row.id, severity: row.label }));
    }
  }
  fs.writeFileSync(judged, judgedLines.length ? judgedLines.join('\n') + '\n' : '');
  const j = f.run(DISPATCH, ['judge', '--ledger', ledger, '--merged', merged, '--judged', judged], CHECKOUT);
  expect(j.status, j.stdout + j.stderr).toBe(0);
  const v = f.run(DISPATCH, ['verify', '--ledger', ledger], CHECKOUT);
  expect(v.status, v.stdout + v.stderr).toBe(0);
  expect(v.stdout).toContain('VERIFY: clean');
  return { ledger, manifest, tree };
}

function parseReviewReadRows(stdout: string): Array<Record<string, any>> {
  const beforeConfig = stdout.split('\n---CONFIG---')[0] ?? '';
  return beforeConfig
    .split('\n')
    .filter(l => l.trim().startsWith('{'))
    .map(l => JSON.parse(l));
}

describe('lib/review-depth: Step 11.5 non-converged rebind rules', () => {
  test('panel mode: converged light test-only pass stays done; unconverged schedules light pass 2 without spurious red-team or redundant adversarial', () => {
    const converged = planReview(
      lightCodeInput(
        { fullPasses: 1, last: 'full', fixedBelow: true, rangeRuntimeLines: 0, pass1Depth: 'light' },
        { adversarialRan: true },
      ),
    );
    expect(converged.class).toBe('code');
    expect(converged.depth).toBe('light');
    expect(converged.stepDepth).toBe('light');
    expect(converged.next.step).toBe('done');
    expect(converged.dispatches).toEqual([]);

    const rebindAfterAdversarial = planReview(
      lightCodeInput(
        { fullPasses: 1, last: 'full', fixedBelow: true, rangeRuntimeLines: 0, pass1Depth: 'light', unconverged: true },
        { adversarialRan: true },
      ),
    );
    expect(rebindAfterAdversarial.class).toBe('code');
    expect(rebindAfterAdversarial.depth).toBe('light');
    expect(rebindAfterAdversarial.stepDepth).toBe('light');
    expect(rebindAfterAdversarial.next.step).toBe('full');
    expect(rebindAfterAdversarial.next.readOnly).toBeUndefined();
    expect(rolesOf(rebindAfterAdversarial.dispatches)).toEqual(['specialist:batched:full']);
    expect(rebindAfterAdversarial.dispatches[0]!.brief_profile).toBe('light-reliability');
    expect(rebindAfterAdversarial.dispatches[0]!.checklists).toContain('reliability');

    // When Security is forced, light depth leaves light-reliability and carries red-team on the batched reader (still no separate red-team).
    const rebindForcedSecurity = planReview(
      lightCodeInput(
        { fullPasses: 1, last: 'full', fixedBelow: true, rangeRuntimeLines: 0, pass1Depth: 'light', unconverged: true },
        { adversarialRan: true, force: ['security'] },
      ),
    );
    expect(rebindForcedSecurity.stepDepth).toBe('light');
    expect(rebindForcedSecurity.next.step).toBe('full');
    expect(rolesOf(rebindForcedSecurity.dispatches)).toEqual(['specialist:batched:full']);
    expect(rebindForcedSecurity.dispatches[0]!.brief_profile).toBeUndefined();
    expect(rebindForcedSecurity.dispatches[0]!.checklists).toContain('red-team');

    const rebindBeforeAdversarial = planReview(
      lightCodeInput(
        { fullPasses: 1, last: 'full', fixedBelow: true, rangeRuntimeLines: 0, pass1Depth: 'light', unconverged: true },
        { adversarialRan: false },
      ),
    );
    expect(rebindBeforeAdversarial.stepDepth).toBe('light');
    expect(rebindBeforeAdversarial.next.step).toBe('full');
    expect(rolesOf(rebindBeforeAdversarial.dispatches)).toEqual([
      'specialist:batched:full',
      'adversarial-native:adversarial:full',
    ]);

    const bareRebind = planReview(
      lightCodeInput(
        { fullPasses: 1, last: 'full', pass1Depth: 'light', unconverged: true },
        { adversarialRan: true },
      ),
    );
    expect(bareRebind.stepDepth).toBe('light');
    expect(bareRebind.next.step).toBe('full');
    expect(rolesOf(bareRebind.dispatches)).toEqual(['specialist:batched:full']);
  });

  test('lean mode (panel risk and panel off): unconverged light pass 1 rebinds the single reader on HEAD; converged stays done', () => {
    for (const panel of ['risk', 'off'] as const) {
      const shape = { panel, readerModel: 'host', platform: 'off' as const, head: HEAD_SHA, platformReview: null };
      const converged = planReview(
        lightCodeInput(
          { fullPasses: 1, last: 'full', fixedBelow: true, rangeRuntimeLines: 0, pass1Depth: 'light' },
          { shape, adversarialRan: true },
        ),
      );
      expect(converged.mode).toBe('lean');
      expect(converged.next.step).toBe('done');
      expect(converged.dispatches).toEqual([]);

      const rebind = planReview(
        lightCodeInput(
          { fullPasses: 1, last: 'full', fixedBelow: true, rangeRuntimeLines: 0, pass1Depth: 'light', unconverged: true },
          { shape, adversarialRan: true },
        ),
      );
      expect(rebind.mode).toBe('lean');
      expect(rebind.depth).toBe('light');
      expect(rebind.stepDepth).toBe('light');
      expect(rebind.next.step).toBe('full');
      expect(rolesOf(rebind.dispatches)).toEqual(['adversarial-native:single:full']);
    }
  });

  test('round-2 cap and cross-run cap: unconverged pure rebind stops with PR_ROUND_CAP in both panel and lean modes', () => {
    const cases: Array<{ label: string; h: History; depth: Depth }> = [
      {
        label: 'in-run round 2 light test-only panel',
        h: { fullPasses: 2, last: 'full', fixedBelow: true, rangeRuntimeLines: 0, unconverged: true },
        depth: 'light',
      },
      {
        label: 'in-run round 2 bare rebind panel',
        h: { fullPasses: 2, last: 'full', unconverged: true },
        depth: 'light',
      },
      {
        label: 'in-run round 2 light test-only lean',
        h: { fullPasses: 2, last: 'full', fixedBelow: true, rangeRuntimeLines: 0, unconverged: true, lean: true },
        depth: 'light',
      },
      {
        label: 'in-run round 2 bare rebind lean',
        h: { fullPasses: 2, last: 'full', unconverged: true, lean: true },
        depth: 'light',
      },
      {
        label: 'cross-run priorFull=1 + fullPasses=1',
        h: { priorFull: 1, fullPasses: 1, last: 'full', fixedBelow: true, rangeRuntimeLines: 0, unconverged: true },
        depth: 'light',
      },
      {
        label: 'cross-run priorFull=1 + fullPasses=1 bare rebind',
        h: { priorFull: 1, fullPasses: 1, last: 'full', unconverged: true },
        depth: 'light',
      },
      {
        label: 'cross-run priorFull=2 after read-only pass',
        h: { priorFull: 2, fullPasses: 1, last: 'full', unconverged: true },
        depth: 'light',
      },
      {
        label: 'past cap fullPasses=3 bare rebind',
        h: { fullPasses: 3, last: 'full', unconverged: true },
        depth: 'light',
      },
    ];
    for (const c of cases) {
      const n = nextStep(c.h, c.depth);
      expect(n.step, c.label).toBe('stop');
      if (c.h.fullPasses <= 2 && (c.h.priorFull ?? 0) < 2) {
        expect(n.reason, c.label).toContain('PR_ROUND_CAP');
      }
    }

    // Open blocker still stops even when unconverged is set.
    expect(
      nextStep({ fullPasses: 1, last: 'full', blockingOpen: true, unconverged: true }, 'light').step,
    ).toBe('stop');
  });

  test('published numbers: light rebind preserves outside-voice (and light-reliability profile) until reviewedNumbers matches; non-code standard pass preserves adversarial-native skip note on numbersChanged', () => {
    const docsPlusTests: Omit<PlanInput, 'history'> = {
      paths: ['docs/bench.md', 'test/a.test.ts'],
      perPath: [
        { path: 'docs/bench.md', lines: 5, binary: false },
        { path: 'test/a.test.ts', lines: 8, binary: false },
      ],
      diffLines: 13,
      scope: {},
      gateTagged: 0,
      numbers: PUBLISHED_NUMBERS,
    };

    // Pass 1 dispatches specialist + outside-voice.
    const p1 = planReview({ ...docsPlusTests, history: { fullPasses: 0, last: 'none' } });
    expect(rolesOf(p1.dispatches)).toEqual(['specialist:batched:medium', 'outside-voice:outside-voice:host']);

    // Rebind before Step 11 (adversarialRan: false, reviewedNumbers: undefined) MUST preserve outside-voice!
    const rebindBeforeStep11 = planReview({
      ...docsPlusTests,
      adversarialRan: false,
      history: { fullPasses: 1, last: 'full', fixedBelow: true, rangeRuntimeLines: 0, pass1Depth: 'light', unconverged: true },
    });
    expect(rebindBeforeStep11.next.step).toBe('full');
    expect(rolesOf(rebindBeforeStep11.dispatches)).toEqual(['specialist:batched:medium', 'outside-voice:outside-voice:host']);

    // Same on a light code diff with published numbers before Step 11 (preserving brief_profile: light-reliability).
    const lightCodeNumbers = planReview(
      lightCodeInput(
        { fullPasses: 1, last: 'full', fixedBelow: true, rangeRuntimeLines: 0, pass1Depth: 'light', unconverged: true },
        { numbers: PUBLISHED_NUMBERS, adversarialRan: false },
      ),
    );
    expect(rolesOf(lightCodeNumbers.dispatches)).toEqual([
      'specialist:batched:full',
      'adversarial-native:adversarial:full',
      'outside-voice:outside-voice:host',
    ]);
    expect(lightCodeNumbers.dispatches.every(d => d.brief_profile === 'light-reliability')).toBe(true);

    // Even when adversarialRan: true, if reviewedNumbers is absent (outside-voice unavailable or numbers added later), outside-voice MUST still run!
    const rebindAdversarialOnly = planReview({
      ...docsPlusTests,
      adversarialRan: true,
      history: { fullPasses: 1, last: 'full', fixedBelow: true, rangeRuntimeLines: 0, pass1Depth: 'light', unconverged: true },
    });
    expect(rolesOf(rebindAdversarialOnly.dispatches)).toEqual(['specialist:batched:medium', 'outside-voice:outside-voice:host']);

    // Only when reviewedNumbers matches the current fingerprint is outside-voice skipped with an accurate reason (not "no numeric claims").
    const rebindAfterStep11 = planReview({
      ...docsPlusTests,
      adversarialRan: true,
      reviewedNumbers: PUBLISHED_NUMBERS.fingerprint,
      history: { fullPasses: 1, last: 'full', fixedBelow: true, rangeRuntimeLines: 0, pass1Depth: 'light', unconverged: true },
    });
    expect(rolesOf(rebindAfterStep11.dispatches)).toEqual(['specialist:batched:medium']);
    expect(rebindAfterStep11.skipped.some(s => s.includes('numbers unchanged'))).toBe(true);
    expect(rebindAfterStep11.skipped.some(s => s.includes('no numeric claims'))).toBe(false);

    // Non-code standard full pass with numbersChanged must keep adversarial-native skip note while dispatching outside-voice.
    const nonCodeChanged = planReview({
      ...docsPlusTests,
      floor: 'standard',
      adversarialRan: true,
      reviewedNumbers: 'stale-fp',
      history: { fullPasses: 1, last: 'full', fixedBelow: true },
    });
    expect(nonCodeChanged.next.step).toBe('full');
    expect(rolesOf(nonCodeChanged.dispatches)).toContain('outside-voice:outside-voice (numbers changed):host');
    expect(nonCodeChanged.skipped).toContain('adversarial-native (run once per invocation)');
    expect(nonCodeChanged.skipped.some(s => s.includes('outside-voice'))).toBe(false);

    // Non-code standard unconverged pass with unreviewed numbers also keeps adversarial-native skip note while dispatching outside-voice.
    const nonCodeUnreviewed = planReview({
      ...docsPlusTests,
      floor: 'standard',
      adversarialRan: true,
      history: { fullPasses: 1, last: 'full', unconverged: true },
    });
    expect(nonCodeUnreviewed.next.step).toBe('full');
    expect(rolesOf(nonCodeUnreviewed.dispatches)).toContain('outside-voice:outside-voice:host');
    expect(nonCodeUnreviewed.skipped).toContain('adversarial-native (run once per invocation)');
  });

  test('readShipReviewRows: moved-commit Step 9 folds only same-pass end-tree Step 11 (never suppresses fresh H2 blockers or steals H1/other-pass voices)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rebind-voice-rows-'));
    try {
      const logPath = path.join(tmp, 'branch-reviews.jsonl');
      const H1 = 'a'.repeat(40);
      const T1 = '1'.repeat(40);
      const H2 = 'b'.repeat(40);
      const T2 = '2'.repeat(40);
      const H3 = 'c'.repeat(40);
      const T3 = '3'.repeat(40);

      // Case A: Step 9 pass 1 moved T1 -> H2/T2 + clean Step 11 pass 1 on H2/T2 => folds into 1 row (never creates a 2nd round).
      fs.writeFileSync(logPath, [
        JSON.stringify({
          skill: 'review', via: 'ship', pass: 1, commit_full: H2, tree: T2,
          completed: true, converged: false, status: 'clean', findings: [{ fingerprint: 'test/a.test.ts:1:t', severity: 'INFORMATIONAL', action: 'fixed', blocking: false }],
          review_binding: { state: 'changed', start_wtree: T1, end_wtree: T2 },
        }),
        JSON.stringify({
          skill: 'adversarial-review', via: 'ship', pass: 1, commit_full: H2, tree: T2,
          completed: true, converged: true, status: 'clean', findings: [],
          review_binding: { state: 'verified', start_wtree: T2, end_wtree: T2 },
        }),
      ].join('\n') + '\n');
      const rowsA = readShipReviewRows(logPath);
      expect(rowsA).toHaveLength(1);
      expect(rowsA[0]!.skill).toBe('review');

      // Case B: Step 11 pass 1 on H2/T2 reports an open CRITICAL blocker matching a fingerprint Step 9 claimed fixed => NOT suppressed!
      fs.writeFileSync(logPath, [
        JSON.stringify({
          skill: 'review', via: 'ship', pass: 1, commit_full: H2, tree: T2,
          completed: true, converged: false, status: 'clean',
          findings: [{ fingerprint: 'src/app.ts:5:bug', severity: 'CRITICAL', action: 'fixed', blocking: true }],
          review_binding: { state: 'changed', start_wtree: T1, end_wtree: T2 },
        }),
        JSON.stringify({
          skill: 'adversarial-review', via: 'ship', pass: 1, commit_full: H2, tree: T2,
          completed: true, converged: false, status: 'issues_found',
          findings: [{ fingerprint: 'src/app.ts:5:bug', severity: 'CRITICAL', action: 'open', blocking: true }],
          review_binding: { state: 'verified', start_wtree: T2, end_wtree: T2 },
        }),
      ].join('\n') + '\n');
      const rowsB = readShipReviewRows(logPath);
      expect(rowsB).toHaveLength(1);
      expect(rowsB[0]!._voice_blocking_open).toEqual(['src/app.ts:5:bug']);

      // Case C: Historical H1/T1 voice row, different-pass (pass 2) voice row, and third-tree H3/T3 voice row stay separate (never stolen/swallowed).
      fs.writeFileSync(logPath, [
        JSON.stringify({
          skill: 'review', via: 'ship', pass: 1, commit_full: H2, tree: T2,
          completed: true, converged: false, status: 'clean', findings: [],
          review_binding: { state: 'changed', start_wtree: T1, end_wtree: T2 },
        }),
        JSON.stringify({
          skill: 'codex-review', via: 'ship', pass: 1, commit_full: H1, tree: T1,
          completed: true, converged: false, status: 'issues_found',
          findings: [{ fingerprint: 'src/app.ts:2:old-h1', severity: 'CRITICAL', action: 'open', blocking: true }],
          review_binding: { state: 'verified', start_wtree: T1, end_wtree: T1 },
        }),
        JSON.stringify({
          skill: 'adversarial-review', via: 'ship', pass: 2, commit_full: H2, tree: T2,
          completed: true, converged: true, status: 'clean', findings: [],
          review_binding: { state: 'verified', start_wtree: T2, end_wtree: T2 },
        }),
        JSON.stringify({
          skill: 'adversarial-review', via: 'ship', pass: 1, commit_full: H3, tree: T3,
          completed: true, converged: true, status: 'clean', findings: [],
          review_binding: { state: 'verified', start_wtree: T3, end_wtree: T3 },
        }),
      ].join('\n') + '\n');
      const rowsC = readShipReviewRows(logPath);
      expect(rowsC).toHaveLength(4);
      expect(rowsC[0]!._voice_blocking_open).toBeUndefined();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('deterministic no-loss replay against frozen pre-change transition table across panels, published numbers, and histories', () => {
    const effortRank = { light: 0, medium: 1, host: 2, full: 3 } as const;
    const depthRank = { light: 0, standard: 1, full: 2 } as const;
    const pl = (p: string, lines: number) => ({ path: p, lines, binary: false });
    const fixturesMap: Record<string, { paths: string[]; perPath: Array<{ path: string; lines: number; binary: boolean }>; diffLines: number; gateTagged: number }> = {
      docs: { paths: ['docs/bench.md'], perPath: [pl('docs/bench.md', 10)], diffLines: 10, gateTagged: 0 },
      tests: { paths: ['test/a.test.ts', 'docs/bench.md'], perPath: [pl('test/a.test.ts', 10), pl('docs/bench.md', 4)], diffLines: 14, gateTagged: 0 },
      lightCode: { paths: ['src/app.ts', 'test/app.test.ts'], perPath: [pl('src/app.ts', 10), pl('test/app.test.ts', 10)], diffLines: 20, gateTagged: 0 },
      standardCode: { paths: ['src/app.ts'], perPath: [pl('src/app.ts', 250)], diffLines: 250, gateTagged: 0 },
      gate: { paths: ['.github/workflows/ci.yml', 'src/app.ts'], perPath: [pl('.github/workflows/ci.yml', 5), pl('src/app.ts', 5)], diffLines: 10, gateTagged: 1 },
    };

    let total = 0;
    let unchanged = 0;
    let upgradedDoneToFull = 0;
    let upgradedDoneToStop = 0;
    let upgradedVoicesToFull = 0;
    let upgradedVoicesToStop = 0;
    let preservedExtraReaders = 0;

    for (const [name, f] of Object.entries(fixturesMap)) {
      for (const panel of ['all', 'risk', 'off'] as const) {
        const shape = { panel, readerModel: 'host', platform: 'off' as const, head: HEAD_SHA, platformReview: null };
        for (const numMode of ['none', 'unreviewed', 'same', 'stale'] as const) {
          const numbers = numMode === 'none' ? NONE_NUMBERS : PUBLISHED_NUMBERS;
          const reviewedNumbers = numMode === 'same' ? PUBLISHED_NUMBERS.fingerprint : numMode === 'stale' ? 'stale-fp' : undefined;
          for (const priorFull of [0, 1, 2]) {
            for (const fullPasses of [0, 1, 2, 3]) {
              for (const last of ['none', 'full'] as const) {
                for (const rangeRuntimeLines of [undefined, 0, 5]) {
                  for (const adversarialRan of [false, true]) {
                    for (let bits = 0; bits < 16; bits++) {
                      total++;
                      const baseHistory: History = {
                        priorFull,
                        fullPasses,
                        last,
                        rangeRuntimeLines,
                        fixedBlocking: !!(bits & 1),
                        fixedBelow: !!(bits & 2),
                        blockingOpen: !!(bits & 4),
                        touchedGate: !!(bits & 8),
                      };
                      const baseInput: PlanInput = { ...f, scope: {}, numbers, reviewedNumbers, shape, adversarialRan, history: baseHistory };
                      const preChangeBaseline = planReviewAt(baseInput, preChangeNextStep);
                      const currentUnset = planReview(baseInput);
                      const currentFalse = planReview({ ...baseInput, history: { ...baseHistory, unconverged: false } });
                      // Real pre-change baseline identity: unset and false match the frozen pre-change table 100%!
                      expect(planSignature(currentUnset), `pre-change baseline ${name} ${numMode}`).toEqual(planSignature(preChangeBaseline));
                      expect(planSignature(currentFalse), `false vs baseline ${name} ${numMode}`).toEqual(planSignature(preChangeBaseline));

                      const rebindPlan = planReview({ ...baseInput, history: { ...baseHistory, unconverged: true } });
                      const a = planSignature(preChangeBaseline);
                      const b = planSignature(rebindPlan);
                      if (JSON.stringify(a) === JSON.stringify(b)) {
                        unchanged++;
                        continue;
                      }
                      expect(depthRank[b.depth]).toBeGreaterThanOrEqual(depthRank[a.depth]);
                      expect(depthRank[b.stepDepth]).toBeGreaterThanOrEqual(depthRank[a.stepDepth]);
                      expect(b.step).not.toBe('done');
                      if (a.step === 'done' && b.step === 'full') {
                        upgradedDoneToFull++;
                        if (f.paths[0] !== 'docs/bench.md' || (numbers.publishes && numMode !== 'same')) {
                          expect(b.dispatches.length).toBeGreaterThan(0);
                        }
                        // Published numbers without a matching reviewedNumbers fingerprint must keep outside-voice in panel mode!
                        if (panel === 'all' && numbers.publishes && reviewedNumbers !== numbers.fingerprint) {
                          expect(b.dispatches.some(d => d.role === 'outside-voice')).toBe(true);
                        }
                      } else if (a.step === 'done' && b.step === 'stop') {
                        upgradedDoneToStop++;
                      } else if (a.step === 'voices' && a.thenDone && b.step === 'full') {
                        upgradedVoicesToFull++;
                        expect(b.dispatches.length).toBeGreaterThanOrEqual(a.dispatches.length);
                      } else if (a.step === 'voices' && a.thenDone && (b.step === 'stop' || (b.step === 'voices' && !b.thenDone))) {
                        upgradedVoicesToStop++;
                      } else if (a.step === b.step) {
                        // Every baseline reader must be preserved at >= effort (only additive outside-voice allowed).
                        preservedExtraReaders++;
                        for (const d of a.dispatches) {
                          const match = b.dispatches.find(x => x.role === d.role && x.name === d.name);
                          expect(match, `kept reader ${d.role}:${d.name}`).toBeDefined();
                          expect(effortRank[match!.effort]).toBeGreaterThanOrEqual(effortRank[d.effort]);
                        }
                        expect(b.dispatches.length).toBeGreaterThanOrEqual(a.dispatches.length);
                      } else {
                        throw new Error(`unexpected transition ${a.step} -> ${b.step} on ${name} panel=${panel} num=${numMode} history=${JSON.stringify(baseHistory)}`);
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }

    expect(total).toBe(138240);
    expect(upgradedDoneToFull).toBeGreaterThan(0);
    expect(upgradedDoneToStop).toBeGreaterThan(0);
    expect(unchanged + upgradedDoneToFull + upgradedDoneToStop + upgradedVoicesToFull + upgradedVoicesToStop + preservedExtraReaders).toBe(total);
  });
});

describe.skipIf(process.platform === 'win32')('CLI end-to-end: Step 11.5 non-converged light test-only rebind', () => {
  test('panel mode end-to-end: p1 non-converged test-only fix -> p2 rebind -> CURRENT review-read -> summary (passes=2, rounds=2) -> finish -> receipt', () => {
    const f = fx(
      { 'src/app.ts': 'export function add(a: number, b: number) { return a + b; }\n', 'test/app.test.ts': "import { expect, test } from 'bun:test';\nimport { add } from '../src/app';\ntest('add', () => expect(add(1, 2)).toBe(3));\n" },
      { 'src/app.ts': 'export function add(a: number, b: number) { return a + b + 0; }\nexport function sub(a: number, b: number) { return a - b; }\n', 'test/app.test.ts': "import { expect, test } from 'bun:test';\nimport { add, sub } from '../src/app';\ntest('add', () => expect(add(1, 2)).toBe(3));\ntest('sub', () => expect(sub(3, 1)).toBe(2));\n" },
    );
    const runId = 'rebind-e2e-1';
    const pre = f.run(PREFLIGHT, ['--base', 'main', '--run', runId], CHECKOUT);
    expect(pre.status, pre.stdout + pre.stderr).toBe(0);
    const since = new Date(Date.now() - 5000).toISOString();

    const baseSha = f.git('rev-parse', 'origin/main').stdout.trim();
    const pass1Head = f.git('rev-parse', 'HEAD').stdout.trim();
    const runDir = path.join(f.root, 'ship-run');

    // Stage Pass 1 into <run>/p1 first (matching ship/DRIVER.md order: pass before --start), then start capture on pass1Head.
    const p1Dir = path.join(runDir, 'p1');
    const stage1 = f.run(DISPATCH, ['pass', '--base', 'main', '--out', p1Dir, '--pass', 'p1', '--diff-base', baseSha, '--', '--pass', '0', '--last', 'none'], CHECKOUT);
    expect(stage1.status, stage1.stdout + stage1.stderr).toBe(0);
    expect(lineOf(stage1.stdout, 'REVIEW_CLASS')).toContain('code');
    expect(lineOf(stage1.stdout, 'REVIEW_DEPTH')).toContain('light');
    const start1 = f.run(LOG, ['--start', 'review'], CHECKOUT);
    expect(start1.status, start1.stderr).toBe(0);
    const token1 = start1.stdout.trim();
    const p1Tree = checkoutTree(f.work);
    const p1Finding = JSON.stringify({
      severity: 'INFORMATIONAL',
      confidence: 8,
      path: 'test/app.test.ts',
      line: 1,
      category: 'testing',
      summary: 'add edge-case assertion for negative numbers',
      fingerprint: 'test/app.test.ts:1:testing',
      specialist: 'testing',
    });
    const p1 = completePass(f, p1Dir, {
      'specialist-batched': `REVIEWED_TREE: ${p1Tree}\n${p1Finding}\n`,
    });

    // Apply below-floor test-only fix during Step 9.4 before finishing Pass 1 log.
    f.write({ 'test/app.test.ts': "import { expect, test } from 'bun:test';\nimport { add, sub } from '../src/app';\ntest('add', () => expect(add(1, 2)).toBe(3));\ntest('sub', () => expect(sub(3, 1)).toBe(2));\ntest('neg', () => expect(sub(1, 3)).toBe(-2));\n" });
    f.commit('test: add negative-number case from pass 1');
    const pass2Head = f.git('rev-parse', 'HEAD').stdout.trim();
    const pass2Tree = f.git('rev-parse', 'HEAD^{tree}').stdout.trim();

    // Log Pass 1 as non-converged after the mid-pass test edit -> review_binding.state = changed (STALE).
    const log1 = f.run(LOG, [
      '--finish',
      token1,
      JSON.stringify({
        skill: 'review',
        timestamp: new Date().toISOString(),
        via: 'ship',
        pass: 1,
        review_scope: 'frozen',
        completed: true,
        converged: false,
        status: 'clean',
        issues_found: 0,
        critical: 0,
        informational: 1,
        findings: [{
          fingerprint: 'test/app.test.ts:1:testing',
          severity: 'INFORMATIONAL',
          action: 'fixed',
          blocking: false,
          ledger_id: 'p1/specialist-batched#1',
          raised_by: 'specialist-batched',
        }],
      }),
    ], CHECKOUT);
    expect(log1.status, log1.stdout + log1.stderr).toBe(0);

    // Stage and complete Pass 1's Step 11 voices on pass2Head/pass2Tree inside <run>/p1 (shared manifest),
    // and log the verbatim ship/sections/adversarial.md payload (which omits "pass") cleanly on pass2Head.
    const stage1Voices = f.run(DISPATCH, ['stage', '--manifest', path.join(p1Dir, 'pass-manifest.json'), '--stage', 'voices'], CHECKOUT);
    expect(stage1Voices.status, stage1Voices.stdout + stage1Voices.stderr).toBe(0);
    const p1VoicesManifest = JSON.parse(fs.readFileSync(path.join(p1Dir, 'pass-manifest.json'), 'utf8'));
    for (const r of (p1VoicesManifest.readers as Array<{ stage?: string; reader: string; role?: string; name?: string; file?: string }>).filter(x => x.stage === 'voices' && x.role && x.file)) {
      const nameArgs = r.name ? ['--name', r.name] : [];
      const sentV = f.run(DISPATCH, ['sent', '--ledger', p1.ledger, '--role', r.role!, ...nameArgs, '--sent', r.file!], CHECKOUT);
      expect(sentV.status, sentV.stdout + sentV.stderr).toBe(0);
      const outPath = path.join(p1Dir, `${r.reader.replace(/[^A-Za-z0-9_.-]+/g, '_')}.out`);
      fs.writeFileSync(outPath, `REVIEWED_TREE: ${checkoutTree(f.work)}\nNO FINDINGS\n`);
      const colV = f.run(DISPATCH, ['collect', '--ledger', p1.ledger, '--role', r.role!, ...nameArgs, '--output', outPath, '--merged', path.join(p1Dir, 'merged.jsonl')], CHECKOUT);
      expect(colV.status, colV.stdout + colV.stderr).toBe(0);
    }
    const jV = f.run(DISPATCH, ['judge', '--ledger', p1.ledger, '--merged', path.join(p1Dir, 'merged.jsonl'), '--judged', path.join(p1Dir, 'judged.jsonl')], CHECKOUT);
    expect(jV.status, jV.stdout + jV.stderr).toBe(0);
    const startAdv = f.run(LOG, ['--start', 'adversarial-review'], CHECKOUT);
    expect(startAdv.status, startAdv.stderr).toBe(0);
    const logAdv = f.run(LOG, [
      '--finish',
      startAdv.stdout.trim(),
      JSON.stringify({
        skill: 'adversarial-review',
        via: 'ship',
        timestamp: new Date().toISOString(),
        status: 'clean',
        source: 'in-host',
        host: 'claude',
        outside_provider: 'host-subagent',
        outside_status: 'completed',
        phase: 'adversarial',
        tier: 'always',
        gate: 'informational',
        commit: pass2Head.slice(0, 7),
        completed: true,
        converged: true,
        findings: [],
      }),
    ], CHECKOUT);
    expect(logAdv.status, logAdv.stdout + logAdv.stderr).toBe(0);

    // Confirm gstack-review-read sees Step 9 as STALE and Step 11 as CURRENT.
    const readBefore = f.run(READ, [], CHECKOUT);
    expect(readBefore.status, readBefore.stderr).toBe(0);
    const rowsBefore = parseReviewReadRows(readBefore.stdout);
    const step9Before = rowsBefore.filter(r => r.skill === 'review').at(-1)!;
    const step11Before = rowsBefore.filter(r => r.skill === 'adversarial-review').at(-1)!;
    expect(step9Before.review_freshness.status).toBe('STALE');
    expect(step11Before.review_freshness.status).toBe('CURRENT');

    // 1) Automatic rebind detection on the exact --fixed-below --range-base <pass1Head> light invocation.
    const autoPlan = f.run(PLAN, [
      '--base', 'main', '--pass', '1', '--last', 'full', '--pass1-depth', 'light',
      '--range-base', pass1Head, '--fixed-below', '--adversarial-ran',
    ], CHECKOUT);
    expect(autoPlan.status, autoPlan.stdout + autoPlan.stderr).toBe(0);
    expect(lineOf(autoPlan.stdout, 'REVIEW_CLASS')).toContain('code');
    expect(lineOf(autoPlan.stdout, 'REVIEW_DEPTH')).toContain('light');
    expect(lineOf(autoPlan.stdout, 'REVIEW_DEPTH')).not.toContain('step=standard');
    expect(lineOf(autoPlan.stdout, 'FIX_RANGE')).toContain('runtime_lines=0');
    expect(lineOf(autoPlan.stdout, 'REVIEW_REBIND')).toContain('pass=1 freshness=STALE binding=changed mode=auto');
    expect(lineOf(autoPlan.stdout, 'NEXT')).toMatch(/^NEXT: full \(Step 11\.5 rebind:/);
    expect(autoPlan.stdout).not.toContain('Step 16 stage 2.1');
    const autoDispatches = autoPlan.stdout.split('\n').filter(l => l.startsWith('DISPATCH: '));
    expect(autoDispatches).toHaveLength(1);
    expect(autoDispatches[0]).toContain('DISPATCH: specialist batched');

    // 2) Explicit --step-11-5-rebind JSON check.
    const explicitJson = f.run(PLAN, [
      '--base', 'main', '--pass', '1', '--last', 'full', '--pass1-depth', 'light',
      '--range-base', pass1Head, '--fixed-below', '--adversarial-ran', '--step-11-5-rebind', '--json',
    ], CHECKOUT);
    expect(explicitJson.status, explicitJson.stdout + explicitJson.stderr).toBe(0);
    const parsed = JSON.parse(explicitJson.stdout);
    expect(parsed.class).toBe('code');
    expect(parsed.depth).toBe('light');
    expect(parsed.step_depth).toBe('light');
    expect(parsed.fix_range.runtime_lines).toBe(0);
    expect(parsed.review_rebind).toMatchObject({ pass: 1, freshness: 'STALE', binding: 'changed', explicit: true });
    expect(parsed.next.step).toBe('full');
    expect(parsed.dispatches.map((d: any) => `${d.role}:${d.name}`)).toEqual(['specialist:batched']);

    // 3) Stage and complete Pass 2 into <run>/p2 via gstack-review-dispatch pass (pass first, then --start).
    const p2Dir = path.join(runDir, 'p2');
    const stage2 = f.run(DISPATCH, [
      'pass', '--base', 'main', '--out', p2Dir, '--pass', 'p2', '--diff-base', baseSha, '--',
      '--pass', '1', '--last', 'full', '--pass1-depth', 'light', '--range-base', pass1Head,
      '--fixed-below', '--adversarial-ran', '--step-11-5-rebind',
    ], CHECKOUT);
    expect(stage2.status, stage2.stdout + stage2.stderr).toBe(0);
    expect(lineOf(stage2.stdout, 'MANIFEST')).toContain('pass=p2 readers=1');
    const start2 = f.run(LOG, ['--start', 'review'], CHECKOUT);
    expect(start2.status, start2.stderr).toBe(0);
    completePass(f, p2Dir);

    // Confirm <run>/p1 is completely untouched and still VERIFY: clean.
    const verifyP1 = f.run(DISPATCH, ['verify', '--ledger', p1.ledger], CHECKOUT);
    expect(verifyP1.status, verifyP1.stdout + verifyP1.stderr).toBe(0);
    expect(verifyP1.stdout).toContain('VERIFY: clean');

    // Log converged Pass 2 on pass2Head.
    const log2 = f.run(LOG, [
      '--finish',
      start2.stdout.trim(),
      JSON.stringify({
        skill: 'review',
        timestamp: new Date().toISOString(),
        via: 'ship',
        pass: 2,
        review_scope: 'frozen',
        completed: true,
        converged: true,
        status: 'clean',
        issues_found: 0,
        critical: 0,
        informational: 0,
        findings: [],
      }),
    ], CHECKOUT);
    expect(log2.status, log2.stdout + log2.stderr).toBe(0);

    // 4) gstack-review-read: BOTH Step 9 Pass 2 and Step 11 are CURRENT on the exact same tree!
    const readAfter = f.run(READ, [], CHECKOUT);
    expect(readAfter.status, readAfter.stderr).toBe(0);
    const rowsAfter = parseReviewReadRows(readAfter.stdout);
    const step9After = rowsAfter.filter(r => r.skill === 'review').at(-1)!;
    const step11After = rowsAfter.filter(r => r.skill === 'adversarial-review').at(-1)!;
    expect(step9After.pass).toBe(2);
    expect(step9After.review_freshness.status).toBe('CURRENT');
    expect(step11After.review_freshness.status).toBe('CURRENT');
    expect(step9After.wtree).toBe(step11After.wtree);
    expect(step9After.commit_full).toBe(pass2Head);

    // 4b) Now that Step 9 Pass 2 is CURRENT on HEAD (pass2Head), --step-11-5-rebind fails closed!
    const refusedCurrent = f.run(PLAN, [
      '--base', 'main', '--pass', '2', '--last', 'full', '--step-11-5-rebind',
    ], CHECKOUT);
    expect(refusedCurrent.status).toBe(3);
    expect(refusedCurrent.stderr).toContain('--step-11-5-rebind refused');
    expect(refusedCurrent.stderr).toContain('already CURRENT on HEAD');

    // 5) gstack-review-scope summary --run <run> reports passes=2, rounds=2.
    const loopFile = path.join(f.root, 'review-loop.json');
    const summary = f.run(SCOPE, ['summary', '--since', since, '--run', runDir, '--out', loopFile, '--json'], CHECKOUT);
    expect(summary.status, summary.stdout + summary.stderr).toBe(0);
    const loopSummary = JSON.parse(fs.readFileSync(loopFile, 'utf8'));
    expect(loopSummary.passes).toBe(2);
    expect(loopSummary.rounds).toBe(2);
    expect(loopSummary.fixed).toBe(1);

    // 6) Step 12 version + Step 16 gstack-ship-release finish --reviewed-tree <pass2Tree> succeeds.
    const ver = f.run(RELEASE, ['version', '--base', 'main', '--bump', 'micro'], CHECKOUT);
    expect(ver.status, ver.stdout + ver.stderr).toBe(0);
    const docsPost = path.join(f.root, 'docs-post.json');
    const snap = f.run(DOCS_CAND, ['snapshot', '--out', docsPost, '--audit-id', 'a1', '--mode', 'edit', '--base', 'main', '--docs', 'README.md'], CHECKOUT);
    expect(snap.status, snap.stderr).toBe(0);
    const finish = f.run(RELEASE, [
      'finish', '--base', 'main', '--reviewed-tree', pass2Tree, '--reviewed-base', baseSha,
      '--docs-post', docsPost, '--lane', LANE,
    ], CHECKOUT);
    expect(finish.status, finish.stdout + finish.stderr).toBe(0);
    expect(lineOf(finish.stdout, 'ROUTE')).toContain('behavior=0');
    expect(finish.stdout).toMatch(/^EVIDENCE: FRESH label=tests/m);

    // 7) gstack-ship-receipt write succeeds with the converged pass-2 loop summary.
    const bodyFile = path.join(f.root, 'pr-body.md');
    fs.writeFileSync(bodyFile, 'Small bugfix and test update.\n\n<!-- gstack:agent-notes -->\n');
    const receipt = f.run(RECEIPT, [
      'write', '--base', 'main', '--session-kind', 'interactive',
      '--review-loop', `@${loopFile}`, '--body', bodyFile, '--json',
    ], CHECKOUT);
    expect(receipt.status, receipt.stdout + receipt.stderr).toBe(0);
    const parsedReceipt = extractReceipt(fs.readFileSync(bodyFile, 'utf8')).receipt!;
    expect(parsedReceipt.review_loop?.passes).toBe(2);
    expect(parsedReceipt.review_loop?.rounds).toBe(2);
  });

  test('lean mode (review.panel: risk) CLI: non-converged light test-only pass 1 plans single lean reader for pass 2', () => {
    const f = fx(
      {
        '.gstack/ship-policy.json': JSON.stringify({ min_gstack_version: '1.94.30.0', review: { panel: 'risk' } }) + '\n',
        'src/app.ts': 'export const a = 1;\n',
        'test/app.test.ts': 'export const t0 = 1;\n',
      },
      { 'src/app.ts': 'export const a = 2;\n', 'test/app.test.ts': 'export const t1 = 1;\n' },
    );
    const pass1Head = f.git('rev-parse', 'HEAD').stdout.trim();
    const start1 = f.run(LOG, ['--start', 'review'], CHECKOUT);
    expect(start1.status, start1.stderr).toBe(0);
    f.write({ 'test/app.test.ts': 'export const t1 = 1;\nexport const t2 = 2;\n' });
    f.commit('test: add edge case');
    const log1 = f.run(LOG, [
      '--finish', start1.stdout.trim(),
      JSON.stringify({ skill: 'review', timestamp: new Date().toISOString(), via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: false, status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [] }),
    ], CHECKOUT);
    expect(log1.status, log1.stderr).toBe(0);

    const plan = f.run(PLAN, [
      '--base', 'main', '--pass', '1', '--last', 'full', '--pass1-depth', 'light',
      '--range-base', pass1Head, '--fixed-below', '--adversarial-ran', '--json',
    ], CHECKOUT);
    expect(plan.status, plan.stdout + plan.stderr).toBe(0);
    const parsed = JSON.parse(plan.stdout);
    expect(parsed.mode).toBe('lean');
    expect(parsed.depth).toBe('light');
    expect(parsed.fix_range.runtime_lines).toBe(0);
    expect(parsed.review_rebind).toMatchObject({ pass: 1, freshness: 'STALE', binding: 'changed', explicit: false });
    expect(parsed.next.step).toBe('full');
    expect(parsed.dispatches.map((d: any) => `${d.role}:${d.name}`)).toEqual(['adversarial-native:single']);
  });

  test('round-2 cap CLI: non-converged pass 2 stops cleanly with PR_ROUND_CAP (never deadlocks at done or opens round 3)', () => {
    const f = fx(
      { 'src/app.ts': 'export const a = 1;\n', 'test/app.test.ts': 'export const t0 = 1;\n' },
      { 'src/app.ts': 'export const a = 2;\n', 'test/app.test.ts': 'export const t1 = 1;\n' },
    );
    // Pass 1 non-converged
    const s1 = f.run(LOG, ['--start', 'review'], CHECKOUT);
    f.write({ 'test/app.test.ts': 'export const t1 = 2;\n' });
    f.commit('test: pass 1 fix');
    expect(f.run(LOG, ['--finish', s1.stdout.trim(), JSON.stringify({ skill: 'review', timestamp: new Date().toISOString(), via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: false, status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [] })], CHECKOUT).status).toBe(0);

    // Pass 2 non-converged
    const pass2Head = f.git('rev-parse', 'HEAD').stdout.trim();
    const s2 = f.run(LOG, ['--start', 'review'], CHECKOUT);
    f.write({ 'test/app.test.ts': 'export const t1 = 3;\n' });
    f.commit('test: pass 2 fix');
    expect(f.run(LOG, ['--finish', s2.stdout.trim(), JSON.stringify({ skill: 'review', timestamp: new Date().toISOString(), via: 'ship', pass: 2, review_scope: 'frozen', completed: true, converged: false, status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [] })], CHECKOUT).status).toBe(0);

    for (const extra of [['--range-base', pass2Head, '--fixed-below'], ['--step-11-5-rebind']]) {
      const plan = f.run(PLAN, ['--base', 'main', '--pass', '2', '--last', 'full', '--pass1-depth', 'light', '--adversarial-ran', ...extra], CHECKOUT);
      expect(plan.status, plan.stdout + plan.stderr).toBe(0);
      expect(lineOf(plan.stdout, 'NEXT')).toContain('NEXT: stop (PR_ROUND_CAP:');
      expect(lineOf(plan.stdout, 'REVIEW_REBIND')).toContain('round cap reached; stop for review decision');
      expect(plan.stdout).not.toContain('DISPATCH: ');
    }
  });

  test('fail-closed --step-11-5-rebind refusals, converged fast-path control, and unflagged commit refusal', () => {
    const f = fx(
      { 'src/app.ts': 'export const a = 1;\n', 'test/app.test.ts': 'export const t0 = 1;\n' },
      { 'src/app.ts': 'export const a = 2;\n', 'test/app.test.ts': 'export const t1 = 1;\n' },
    );
    const pass1Head = f.git('rev-parse', 'HEAD').stdout.trim();

    // Usage errors (exit 2): --last none, --pass 0, --post-review, and --citation-ledger combinations.
    expect(f.run(PLAN, ['--base', 'main', '--pass', '0', '--last', 'none', '--step-11-5-rebind'], CHECKOUT).status).toBe(2);
    expect(f.run(PLAN, ['--base', 'main', '--pass', '1', '--last', 'full', '--post-review', '--step-11-5-rebind'], CHECKOUT).status).toBe(2);
    expect(f.run(PLAN, ['--base', 'main', '--pass', '1', '--last', 'full', '--citation-ledger', '/nonexistent', '--step-11-5-rebind'], CHECKOUT).status).toBe(2);

    // Refused (exit 3) when no Step 9 row exists.
    const noRow = f.run(PLAN, ['--base', 'main', '--pass', '1', '--last', 'full', '--step-11-5-rebind'], CHECKOUT);
    expect(noRow.status).toBe(3);
    expect(noRow.stderr).toContain('--step-11-5-rebind refused');
    expect(noRow.stderr).toContain('no Step 9 review row');

    // Refused (exit 3) when Step 9 stopped with unresolved blockers on an unchanged tree.
    const sOpen = f.run(LOG, ['--start', 'review'], CHECKOUT);
    expect(f.run(LOG, [
      '--finish', sOpen.stdout.trim(),
      JSON.stringify({
        skill: 'review',
        timestamp: new Date().toISOString(),
        via: 'ship',
        pass: 1,
        review_scope: 'frozen',
        completed: true,
        converged: false,
        status: 'issues_found',
        issues_found: 1,
        critical: 1,
        informational: 0,
        findings: [{ fingerprint: 'src/app.ts:1:correctness', severity: 'CRITICAL', action: 'open', blocking: true }],
      }),
    ], CHECKOUT).status).toBe(0);
    const openBlocker = f.run(PLAN, ['--base', 'main', '--pass', '1', '--last', 'full', '--step-11-5-rebind'], CHECKOUT);
    expect(openBlocker.status).toBe(3);
    expect(openBlocker.stderr).toContain('unresolved findings on an unchanged tree');

    // Commit a test-only fix and verify unflagged commit (no --fixed-below, no --step-11-5-rebind) still refuses with review_required_no_readers.
    f.write({ 'test/app.test.ts': 'export const t1 = 1;\nexport const t2 = 2;\n' });
    f.commit('test: unflagged test edit');
    const unflagged = f.run(PLAN, ['--base', 'main', '--pass', '1', '--last', 'full', '--range-base', pass1Head], CHECKOUT);
    expect(unflagged.status).toBe(3);
    expect(unflagged.stderr).toContain('(review_required_no_readers)');

    // Log a clean converged Pass 1 on HEAD -> --step-11-5-rebind refuses, and --fixed-below --range-base <pass1Head> keeps NEXT: done.
    const sClean = f.run(LOG, ['--start', 'review'], CHECKOUT);
    expect(f.run(LOG, [
      '--finish', sClean.stdout.trim(),
      JSON.stringify({ skill: 'review', timestamp: new Date().toISOString(), via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [] }),
    ], CHECKOUT).status).toBe(0);
    const convergedRefused = f.run(PLAN, ['--base', 'main', '--pass', '1', '--last', 'full', '--step-11-5-rebind'], CHECKOUT);
    expect(convergedRefused.status).toBe(3);
    expect(convergedRefused.stderr).toContain('already CURRENT on HEAD');

    const convergedDone = f.run(PLAN, [
      '--base', 'main', '--pass', '1', '--last', 'full', '--pass1-depth', 'light',
      '--range-base', pass1Head, '--fixed-below', '--adversarial-ran',
    ], CHECKOUT);
    expect(convergedDone.status, convergedDone.stdout + convergedDone.stderr).toBe(0);
    expect(lineOf(convergedDone.stdout, 'NEXT')).toMatch(/^NEXT: done /);
    expect(convergedDone.stdout).not.toContain('REVIEW_REBIND:');
  });

  test('colliding branch slugs (feature/a vs feature-a): stale Step 9 row on feature/a never authorizes rebind on feature-a', () => {
    const f = fx(
      { 'src/app.ts': 'export const a = 1;\n', 'test/app.test.ts': 'export const t0 = 1;\n' },
      { 'src/app.ts': 'export const a = 2;\n', 'test/app.test.ts': 'export const t1 = 1;\n' },
    );
    expect(f.git('checkout', '-qb', 'feature/a').status).toBe(0);
    const s1 = f.run(LOG, ['--start', 'review'], CHECKOUT);
    expect(s1.status, s1.stderr).toBe(0);
    f.write({ 'test/app.test.ts': 'export const t1 = 2;\n' });
    f.commit('test: edit on feature/a');
    expect(f.run(LOG, [
      '--finish', s1.stdout.trim(),
      JSON.stringify({ skill: 'review', timestamp: new Date().toISOString(), via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: false, status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [] }),
    ], CHECKOUT).status).toBe(0);

    // Switch to colliding branch name feature-a (same slugged *-reviews.jsonl filename!).
    expect(f.git('checkout', '-qb', 'feature-a', 'origin/main').status).toBe(0);
    f.write({ 'src/app.ts': 'export const a = 3;\n', 'test/app.test.ts': 'export const t1 = 1;\n' });
    f.commit('feat: feature-a pass1');
    const featAPass1 = f.git('rev-parse', 'HEAD').stdout.trim();
    f.write({ 'test/app.test.ts': 'export const t1 = 9;\n' });
    f.commit('test: feature-a test edit');

    // Explicit --step-11-5-rebind on feature-a MUST refuse (feature/a's row has a different review_binding.branch_id).
    const refused = f.run(PLAN, ['--base', 'main', '--pass', '1', '--last', 'full', '--step-11-5-rebind'], CHECKOUT);
    expect(refused.status).toBe(3);
    expect(refused.stderr).toContain('--step-11-5-rebind refused');
    expect(refused.stderr).toContain('no Step 9 review row');

    // Auto-detect must NOT trigger from feature/a's row either.
    const auto = f.run(PLAN, [
      '--base', 'main', '--pass', '1', '--last', 'full', '--pass1-depth', 'light',
      '--range-base', featAPass1, '--fixed-below', '--adversarial-ran',
    ], CHECKOUT);
    expect(auto.status, auto.stdout + auto.stderr).toBe(0);
    expect(lineOf(auto.stdout, 'NEXT')).toMatch(/^NEXT: done /);
    expect(auto.stdout).not.toContain('REVIEW_REBIND:');
  });

  test('--step-11-5-rebind --blocking-open reports the blocker stop truthfully on REVIEW_REBIND (not round cap)', () => {
    const f = fx(
      { 'src/app.ts': 'export const a = 1;\n', 'test/app.test.ts': 'export const t0 = 1;\n' },
      { 'src/app.ts': 'export const a = 2;\n', 'test/app.test.ts': 'export const t1 = 1;\n' },
    );
    const s1 = f.run(LOG, ['--start', 'review'], CHECKOUT);
    expect(s1.status, s1.stderr).toBe(0);
    f.write({ 'test/app.test.ts': 'export const t1 = 2;\n' });
    f.commit('test: edit');
    expect(f.run(LOG, [
      '--finish', s1.stdout.trim(),
      JSON.stringify({ skill: 'review', timestamp: new Date().toISOString(), via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: false, status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [] }),
    ], CHECKOUT).status).toBe(0);

    const plan = f.run(PLAN, [
      '--base', 'main', '--pass', '1', '--last', 'full', '--step-11-5-rebind', '--blocking-open',
    ], CHECKOUT);
    expect(plan.status, plan.stdout + plan.stderr).toBe(0);
    expect(lineOf(plan.stdout, 'NEXT')).toContain('NEXT: stop (a blocking finding is still open');
    expect(lineOf(plan.stdout, 'REVIEW_REBIND')).toContain('stopped: a blocking finding is still open');
    expect(lineOf(plan.stdout, 'REVIEW_REBIND')).not.toContain('round cap reached');
  });

  test('legacy string-valued pass id (pass: "2") in review log is normalized via positivePassNumber and refused against --pass 1', () => {
    const f = fx(
      { 'src/app.ts': 'export const a = 1;\n', 'test/app.test.ts': 'export const t0 = 1;\n' },
      { 'src/app.ts': 'export const a = 2;\n', 'test/app.test.ts': 'export const t1 = 1;\n' },
    );
    const s1 = f.run(LOG, ['--start', 'review'], CHECKOUT);
    expect(s1.status, s1.stderr).toBe(0);
    f.write({ 'test/app.test.ts': 'export const t1 = 2;\n' });
    f.commit('test: edit');
    expect(f.run(LOG, [
      '--finish', s1.stdout.trim(),
      JSON.stringify({ skill: 'review', timestamp: new Date().toISOString(), via: 'ship', pass: 2, review_scope: 'frozen', completed: true, converged: false, status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [] }),
    ], CHECKOUT).status).toBe(0);
    // Simulate a legacy pre-#5389 JSONL row that stored pass as string "2".
    const projDir = path.join(f.state, 'projects');
    const slugDir = fs.readdirSync(projDir)[0]!;
    const logFile = fs.readdirSync(path.join(projDir, slugDir)).find(n => n.endsWith('-reviews.jsonl'))!;
    const logPath = path.join(projDir, slugDir, logFile);
    const rows = fs.readFileSync(logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    rows[rows.length - 1].pass = '2';
    fs.writeFileSync(logPath, rows.map(r => JSON.stringify(r)).join('\n') + '\n');

    // Asking for --pass 1 against a pass: "2" row MUST refuse (never relabel pass 2 as pass 1!).
    const mismatched = f.run(PLAN, ['--base', 'main', '--pass', '1', '--last', 'full', '--step-11-5-rebind'], CHECKOUT);
    expect(mismatched.status).toBe(3);
    expect(mismatched.stderr).toContain('is pass 2, not --pass 1');

    // Asking for --pass 2 matches the normalized pass 2 and hits PR_ROUND_CAP stop.
    const capped = f.run(PLAN, ['--base', 'main', '--pass', '2', '--last', 'full', '--step-11-5-rebind'], CHECKOUT);
    expect(capped.status, capped.stdout + capped.stderr).toBe(0);
    expect(lineOf(capped.stdout, 'NEXT')).toContain('NEXT: stop (PR_ROUND_CAP:');
  });

  test('detached HEAD open /ship run preserves logged.passes across fix commits', () => {
    const f = fx(
      { 'src/app.ts': 'export const a = 1;\n', 'test/app.test.ts': 'export const t0 = 1;\n' },
      { 'src/app.ts': 'export const a = 2;\n', 'test/app.test.ts': 'export const t1 = 1;\n' },
    );
    const pre = f.run(PREFLIGHT, ['--base', 'main', '--run', 'detached-1'], CHECKOUT);
    expect(pre.status, pre.stdout + pre.stderr).toBe(0);
    const detachedStart = f.git('rev-parse', 'HEAD').stdout.trim();
    expect(f.git('checkout', '--detach', detachedStart).status).toBe(0);

    const s1 = f.run(LOG, ['--start', 'review'], CHECKOUT);
    expect(s1.status, s1.stderr).toBe(0);
    f.write({ 'test/app.test.ts': 'export const t1 = 2;\n' });
    f.commit('test: detached fix');
    expect(f.run(LOG, [
      '--finish', s1.stdout.trim(),
      JSON.stringify({ skill: 'review', timestamp: new Date().toISOString(), via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: false, status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [] }),
    ], CHECKOUT).status).toBe(0);

    // HEAD SHA changed after commit, yet logged.passes MUST still be 1 (not 0!).
    const plan = f.run(PLAN, [
      '--base', 'main', '--pass', '1', '--last', 'full', '--pass1-depth', 'light',
      '--range-base', detachedStart, '--fixed-below', '--adversarial-ran',
    ], CHECKOUT);
    expect(plan.status, plan.stdout + plan.stderr).toBe(0);
    expect(lineOf(plan.stdout, 'NEXT')).toMatch(/^NEXT: full \(Step 11\.5 rebind:/);
    expect(lineOf(plan.stdout, 'PASS_COUNT')).toContain('finished=1 next_pass=2');
  });

  test('pre-commit Step 9 order: clean Step 11 (no pass) allows rebind, while post-fix Step 11 open blocker sharing a fixed fingerprint is never dropped', () => {
    const f = fx(
      { 'src/app.ts': 'export const a = 1;\n', 'test/app.test.ts': 'export const t = 1;\n' },
      { 'src/app.ts': 'export const a = 2;\n', 'test/app.test.ts': 'export const t = 1;\n' },
    );
    const pre = f.run(PREFLIGHT, ['--base', 'main', '--run', 'precommit-rebind-1'], CHECKOUT);
    expect(pre.status, pre.stdout + pre.stderr).toBe(0);
    const baseSha = f.git('rev-parse', 'origin/main').stdout.trim();
    const pass1Head = f.git('rev-parse', 'HEAD').stdout.trim();
    const runDir = path.join(f.root, 'ship-precommit');
    const p1Dir = path.join(runDir, 'p1');
    const stage1 = f.run(DISPATCH, ['pass', '--base', 'main', '--out', p1Dir, '--pass', 'p1', '--diff-base', baseSha, '--', '--pass', '0', '--last', 'none'], CHECKOUT);
    expect(stage1.status, stage1.stdout + stage1.stderr).toBe(0);
    const s1 = f.run(LOG, ['--start', 'review'], CHECKOUT);
    expect(s1.status, s1.stderr).toBe(0);
    completePass(f, p1Dir);

    // Canonical review-army.md order: edit working tree BEFORE git commit, log --finish review, THEN commit.
    f.write({ 'test/app.test.ts': 'export const t = 2;\n' });
    const log1 = f.run(LOG, [
      '--finish', s1.stdout.trim(),
      JSON.stringify({
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date().toISOString(),
        completed: true, converged: false, status: 'clean', issues_found: 0, critical: 0, informational: 1,
        findings: [{ fingerprint: 'test/app.test.ts:1:testing', severity: 'INFORMATIONAL', action: 'fixed', blocking: false }],
      }),
    ], CHECKOUT);
    expect(log1.status, log1.stdout + log1.stderr).toBe(0);
    f.commit('test: canonical pre-commit step 9 edit');
    const pass2Head = f.git('rev-parse', 'HEAD').stdout.trim();

    // Log verbatim adversarial.md Step 11 (no pass) cleanly on committed pass2Head -> stays 1/2, rebind succeeds!
    const sAdv = f.run(LOG, ['--start', 'adversarial-review'], CHECKOUT);
    expect(sAdv.status, sAdv.stderr).toBe(0);
    const logAdv = f.run(LOG, [
      '--finish', sAdv.stdout.trim(),
      JSON.stringify({
        skill: 'adversarial-review', via: 'ship', timestamp: new Date().toISOString(),
        status: 'clean', source: 'in-host', phase: 'adversarial', tier: 'always', gate: 'informational',
        commit: pass2Head.slice(0, 7), completed: true, converged: true, findings: [],
      }),
    ], CHECKOUT);
    expect(logAdv.status, logAdv.stdout + logAdv.stderr).toBe(0);

    const plan = f.run(PLAN, [
      '--base', 'main', '--pass', '1', '--last', 'full', '--pass1-depth', 'light',
      '--range-base', pass1Head, '--fixed-below', '--adversarial-ran', '--step-11-5-rebind',
    ], CHECKOUT);
    expect(plan.status, plan.stdout + plan.stderr).toBe(0);
    expect(lineOf(plan.stdout, 'NEXT')).toMatch(/^NEXT: full \(Step 11\.5 rebind:/);
    expect(plan.stdout).not.toContain('PR_ROUND_CAP');

    // Direct unit check on readShipReviewRows: pre-commit Step 9 (commit_full=C1, tree=T1, end_wtree=T2)
    // + post-fix Step 11 on C2/T2 with an open CRITICAL sharing the Step 9 'fixed' fingerprint MUST NOT erase it!
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-precommit-voice-'));
    try {
      const logPath = path.join(tmpDir, 'reviews.jsonl');
      const h1 = '1'.repeat(40), t1 = 'a'.repeat(40), h2 = '2'.repeat(40), t2 = 'b'.repeat(40);
      fs.writeFileSync(logPath, [
        JSON.stringify({
          skill: 'review', via: 'ship', pass: 1, timestamp: '2026-12-15T00:00:01Z',
          status: 'issues_found', completed: true, converged: false,
          commit_full: h1, tree: t1, wtree: t2,
          review_binding: { state: 'changed', start_wtree: t1, end_wtree: t2 },
          findings: [{ fingerprint: 'src/app.ts:1:bug', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
        }),
        JSON.stringify({
          skill: 'adversarial-review', via: 'ship', pass: 1, timestamp: '2026-12-15T00:00:02Z',
          status: 'issues_found', source: 'in-host', phase: 'adversarial', completed: true, converged: false,
          commit_full: h2, tree: t2, wtree: t2,
          review_binding: { state: 'verified', start_wtree: t2, end_wtree: t2 },
          findings: [{ fingerprint: 'src/app.ts:1:bug', severity: 'CRITICAL', blocking: true, action: 'open' }],
        }),
      ].join('\n') + '\n');
      const rows = readShipReviewRows(logPath);
      expect(rows).toHaveLength(1);
      expect(rows[0]!._voice_blocking_open).toEqual(['src/app.ts:1:bug']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('--step-11-5-rebind fails closed on unchanged-tree deferred in-diff CRITICAL and un-dispositioned gate finding', () => {
    const f = fx(
      { 'src/app.ts': 'export const a = 1;\n', 'test/app.test.ts': 'export const t = 1;\n' },
      { 'src/app.ts': 'export const a = 2;\n', 'test/app.test.ts': 'export const t = 1;\n' },
    );
    // 1) Deferred in-diff CRITICAL on unchanged HEAD (bindReview zeroes status=clean, issues_found=0, critical=0; rulingGap flags it).
    const sDef = f.run(LOG, ['--start', 'review'], CHECKOUT);
    expect(sDef.status, sDef.stderr).toBe(0);
    expect(f.run(LOG, [
      '--finish', sDef.stdout.trim(),
      JSON.stringify({
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date().toISOString(),
        completed: true, converged: false, status: 'issues_found', issues_found: 1, critical: 1, informational: 0,
        findings: [{ fingerprint: 'src/app.ts:1:bug', severity: 'CRITICAL', action: 'deferred', blocking: true }],
      }),
    ], CHECKOUT).status).toBe(0);
    const defRes = f.run(PLAN, ['--base', 'main', '--pass', '1', '--last', 'full', '--step-11-5-rebind'], CHECKOUT);
    expect(defRes.status).toBe(3);
    expect(defRes.stderr).toContain('unresolved findings on an unchanged tree');
    expect(defRes.stderr).toContain('owner ruling');

    // 2) Un-dispositioned gate finding on unchanged HEAD.
    const sGate = f.run(LOG, ['--start', 'review'], CHECKOUT);
    expect(sGate.status, sGate.stderr).toBe(0);
    expect(f.run(LOG, [
      '--finish', sGate.stdout.trim(),
      JSON.stringify({
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date().toISOString(),
        completed: true, converged: false, status: 'clean', issues_found: 0, critical: 0, informational: 0,
        findings: [{ fingerprint: 'src/app.ts:1:gate', severity: 'INFORMATIONAL', action: 'kept', gate: 'gate', gate_id: 'g-1' }],
      }),
    ], { ...CHECKOUT, GSTACK_SESSION_KIND: 'unattended' }).status).toBe(0);
    const gateRes = f.run(PLAN, ['--base', 'main', '--pass', '1', '--last', 'full', '--step-11-5-rebind'], CHECKOUT);
    expect(gateRes.status).toBe(3);
    expect(gateRes.stderr).toContain('unresolved findings on an unchanged tree');
  });

  test('inspectStep9Rebind branches: clean base-merge CURRENT refusal, ruled-cleared CURRENT refusal, undated row refusal, and fix-range rebind', () => {
    const f = fx(
      { 'src/app.ts': 'export const a = 1;\n', 'docs/other.md': 'base\n' },
      { 'src/app.ts': 'export const a = 2;\n' },
    );
    const APPROVALS = path.join(BIN, 'gstack-approvals');

    // 1) Ruled-cleared unchanged incomplete row becomes CURRENT -> --step-11-5-rebind refuses as already CURRENT.
    const head1 = f.git('rev-parse', 'HEAD').stdout.trim();
    const sRuled = f.run(LOG, ['--start', 'review'], CHECKOUT);
    expect(sRuled.status, sRuled.stderr).toBe(0);
    expect(f.run(LOG, [
      '--finish', sRuled.stdout.trim(),
      JSON.stringify({
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date().toISOString(),
        completed: true, converged: false, status: 'issues_found', issues_found: 1, critical: 1, informational: 0,
        findings: [{ fingerprint: 'src/app.ts:1:ruled', severity: 'CRITICAL', action: 'deferred', blocking: true }],
      }),
    ], CHECKOUT).status).toBe(0);
    const rule = f.run(APPROVALS, [
      'rule', '--finding', 'src/app.ts:1:ruled', '--head', head1,
      '--reason', 'accepted for test', '--words', 'ship it', '--by', 'Owner', '--owner-ref', 'PR-1:issuecomment-1',
    ], CHECKOUT);
    expect(rule.status, rule.stdout + rule.stderr).toBe(0);
    const ruledPlan = f.run(PLAN, ['--base', 'main', '--pass', '1', '--last', 'full', '--step-11-5-rebind'], CHECKOUT);
    expect(ruledPlan.status).toBe(3);
    expect(ruledPlan.stderr).toContain('already CURRENT on HEAD');

    // 2) Clean base-only merge carry: verified Pass 1 + clean merge of unrelated origin/main commit -> already CURRENT.
    const sBase = f.run(LOG, ['--start', 'review'], CHECKOUT);
    expect(sBase.status, sBase.stderr).toBe(0);
    expect(f.run(LOG, [
      '--finish', sBase.stdout.trim(),
      JSON.stringify({
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date().toISOString(),
        completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [],
      }),
    ], CHECKOUT).status).toBe(0);
    const curBranch = f.git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    expect(f.git('checkout', 'main').status).toBe(0);
    f.write({ 'docs/other.md': 'base updated on main\n' });
    f.commit('docs: advance origin/main');
    expect(f.git('push', 'origin', 'main').status).toBe(0);
    expect(f.git('checkout', curBranch).status).toBe(0);
    expect(f.git('merge', '--no-edit', 'origin/main').status).toBe(0);
    const mergedPlan = f.run(PLAN, ['--base', 'main', '--pass', '1', '--last', 'full', '--step-11-5-rebind'], CHECKOUT);
    expect(mergedPlan.status).toBe(3);
    expect(mergedPlan.stderr).toContain('already CURRENT on HEAD');

    // 3) Fix-range pass row -> UNVERIFIED (binding=fix-range) -> --step-11-5-rebind schedules full Pass 2!
    const fFix = fx(
      { 'src/app.ts': 'export const a = 1;\n' },
      { 'src/app.ts': 'export const a = 2;\n' },
    );
    const sF = fFix.run(LOG, ['--start', 'review'], CHECKOUT);
    expect(fFix.run(LOG, [
      '--finish', sF.stdout.trim(),
      JSON.stringify({ skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date().toISOString(), completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [] }),
    ], CHECKOUT).status).toBe(0);
    const projDir = path.join(fFix.state, 'projects');
    const slugDir = fs.readdirSync(projDir)[0]!;
    const logFile = fs.readdirSync(path.join(projDir, slugDir)).find(n => n.endsWith('-reviews.jsonl'))!;
    const logPath = path.join(projDir, slugDir, logFile);
    const curTree = fFix.git('rev-parse', 'HEAD^{tree}').stdout.trim();
    const rows = fs.readFileSync(logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const branchId = rows.at(-1).review_binding.branch_id;
    rows[rows.length - 1] = {
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', scope: 'fix-range',
      timestamp: new Date(Date.now() + 2000).toISOString(),
      completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [],
      commit_full: fFix.git('rev-parse', 'HEAD').stdout.trim(), tree: curTree,
      review_binding: { state: 'fix-range', range_start_wtree: curTree, range_end_wtree: curTree, branch_id: branchId },
    };
    fs.writeFileSync(logPath, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    const fixRangePlan = fFix.run(PLAN, ['--base', 'main', '--pass', '1', '--last', 'full', '--step-11-5-rebind'], CHECKOUT);
    expect(fixRangePlan.status, fixRangePlan.stdout + fixRangePlan.stderr).toBe(0);
    expect(lineOf(fixRangePlan.stdout, 'REVIEW_REBIND')).toContain('binding=fix-range');
    expect(lineOf(fixRangePlan.stdout, 'NEXT')).toMatch(/^NEXT: full \(Step 11\.5 rebind:/);

    // 4) Undated Step 9 row inside an open /ship run -> refused exit 3 with explicit undated reason.
    const fUndated = fx(
      { 'src/app.ts': 'export const a = 1;\n' },
      { 'src/app.ts': 'export const a = 2;\n' },
    );
    expect(fUndated.run(PREFLIGHT, ['--base', 'main', '--run', 'undated-1'], CHECKOUT).status).toBe(0);
    const sU = fUndated.run(LOG, ['--start', 'review'], CHECKOUT);
    expect(fUndated.run(LOG, [
      '--finish', sU.stdout.trim(),
      JSON.stringify({ skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date().toISOString(), completed: true, converged: false, status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [] }),
    ], CHECKOUT).status).toBe(0);
    const uProj = path.join(fUndated.state, 'projects');
    const uSlug = fs.readdirSync(uProj)[0]!;
    const uLog = fs.readdirSync(path.join(uProj, uSlug)).find(n => n.endsWith('-reviews.jsonl'))!;
    const uPath = path.join(uProj, uSlug, uLog);
    const uRows = fs.readFileSync(uPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    delete uRows[uRows.length - 1].timestamp;
    delete uRows[uRows.length - 1].review_binding.started_at;
    fs.writeFileSync(uPath, uRows.map(r => JSON.stringify(r)).join('\n') + '\n');
    const undatedPlan = fUndated.run(PLAN, ['--base', 'main', '--pass', '1', '--last', 'full', '--step-11-5-rebind'], CHECKOUT);
    expect(undatedPlan.status).toBe(2);
    expect(undatedPlan.stderr).toContain('review log holds 0');
  });

  test('lib/review-eligibility: p1 specialist on T1 + voices on T2 with verified adversarial-review passes strict eligibility, while tampered non-voice/unverified/T3 events refuse REVIEW_TREE_MISMATCH', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-elig-rebind-'));
    try {
      const t1 = '1'.repeat(40), t2 = '2'.repeat(40), t3 = '3'.repeat(40);
      const p1Ledger = path.join(tmp, 'p1', 'review-ledger.jsonl');
      const p2Ledger = path.join(tmp, 'p2', 'review-ledger.jsonl');
      fs.mkdirSync(path.dirname(p1Ledger), { recursive: true });
      fs.mkdirSync(path.dirname(p2Ledger), { recursive: true });

      const writeEvents = (file: string, events: object[]) => fs.writeFileSync(file, events.map(e => JSON.stringify(e)).join('\n') + '\n');
      const baseSummary = {
        scope: 'frozen' as const,
        passes: 2,
        rounds: 2,
        ledgers_read: 2,
        review_complete: true,
        review_tree: `${t2} /repo`,
        open: [],
        unbound: [],
        voided: [],
      } as any;
      const p1Row = {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: false,
        commit_full: 'a'.repeat(40), tree: t2, wtree: t2,
        review_binding: { state: 'changed', start_wtree: t1, end_wtree: t2 },
        findings: [],
      };
      const advRow = {
        skill: 'adversarial-review', via: 'ship', completed: true, converged: true, status: 'clean',
        commit_full: 'b'.repeat(40), tree: t2, wtree: t2,
        review_binding: { state: 'verified', start_wtree: t2, end_wtree: t2 },
        findings: [],
      };
      const p2Row = {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', completed: true, converged: true, status: 'clean',
        commit_full: 'b'.repeat(40), tree: t2, wtree: t2,
        review_binding: { state: 'verified', start_wtree: t2, end_wtree: t2 },
        findings: [],
      };
      writeEvents(p2Ledger, [
        { event: 'rendered', reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: t2 },
        { event: 'output', reader: 'specialist-batched', tree: t2, reported_tree: t2 },
      ]);

      // Positive: p1 specialist on T1 + Step 11 voices on T2 + verified adversarial-review on T2 -> strict ok!
      writeEvents(p1Ledger, [
        { event: 'rendered', reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: t1 },
        { event: 'output', reader: 'specialist-batched', tree: t1, reported_tree: t1 },
        { event: 'rendered', reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: t2 },
        { event: 'output', reader: 'adversarial-native', tree: t2, reported_tree: t2 },
      ]);
      const ok = evaluateReviewRun({
        summary: baseSummary, rows: [p1Row, advRow, p2Row], files: [p1Ledger, p2Ledger],
        since: '2026-12-15T00:00:00Z', base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
      });
      expect(ok).toEqual({ mode: 'strict' });

      // Negative A: specialist-batched tampered to T2 in p1 MUST still refuse REVIEW_TREE_MISMATCH.
      writeEvents(p1Ledger, [
        { event: 'rendered', reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: t2 },
        { event: 'output', reader: 'specialist-batched', tree: t2, reported_tree: t2 },
      ]);
      const badSpec = evaluateReviewRun({
        summary: baseSummary, rows: [p1Row, advRow, p2Row], files: [p1Ledger, p2Ledger],
        since: '2026-12-15T00:00:00Z', base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
      });
      expect(badSpec).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

      // Negative B: p1 voices on T2 WITHOUT a verified adversarial-review row on T2 MUST refuse REVIEW_TREE_MISMATCH.
      writeEvents(p1Ledger, [
        { event: 'rendered', reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: t1 },
        { event: 'output', reader: 'specialist-batched', tree: t1, reported_tree: t1 },
        { event: 'rendered', reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: t2 },
        { event: 'output', reader: 'adversarial-native', tree: t2, reported_tree: t2 },
      ]);
      const noAdv = evaluateReviewRun({
        summary: baseSummary, rows: [p1Row, p2Row], files: [p1Ledger, p2Ledger],
        since: '2026-12-15T00:00:00Z', base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
      });
      expect(noAdv).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

      // Negative C: p1 voice on unrelated third tree T3 MUST refuse REVIEW_TREE_MISMATCH.
      writeEvents(p1Ledger, [
        { event: 'rendered', reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: t1 },
        { event: 'output', reader: 'specialist-batched', tree: t1, reported_tree: t1 },
        { event: 'rendered', reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: t3 },
        { event: 'output', reader: 'adversarial-native', tree: t3, reported_tree: t3 },
      ]);
      const badT3 = evaluateReviewRun({
        summary: baseSummary, rows: [p1Row, advRow, p2Row], files: [p1Ledger, p2Ledger],
        since: '2026-12-15T00:00:00Z', base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
      });
      expect(badT3).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('generated ship templates and docs consistently describe --step-11-5-rebind', () => {
    for (const rel of [
      'ship/sections/review-army.md',
      'ship/sections/release-prep.md',
      'ship/DRIVER.md',
      'docs/troubleshooting.md',
      'docs/review-policy.md',
    ]) {
      const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      expect(content, rel).toContain('--step-11-5-rebind');
    }
  });
});
