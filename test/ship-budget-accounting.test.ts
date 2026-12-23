/**
 * Regression suite for ship-budget step-range accounting, projection direction,
 * reserve handling, and lapsed re-attach step derivation. All fixtures are synthetic.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  canonicalStep,
  DEFAULT_TAIL,
  loadCalibration,
  nextShipStep,
  projector,
  segmentEstimate,
  SHIP_STEPS,
  shipStepSlice,
  smallRunSegment,
  unitConstants,
} from '../lib/ship-budget';

const EXPLICIT_CAP = 50_000_000;
import { stopLines } from '../lib/ship-budget-cli';
import { budgetHarness, type Harness } from './helpers/ship-budget-harness';

const cal = loadCalibration();
const K = unitConstants(cal, 'capy-tokens');
const harnesses: Harness[] = [];
const fresh = () => { const h = budgetHarness(); harnesses.push(h); return h; };
afterEach(() => { while (harnesses.length) harnesses.pop()!.cleanup(); });

function recoverCap(out: string): number {
  const m = out.match(/^RECOVER: \/gstack-ship --resume \S+ --token-cap (\d+)$/m);
  if (!m) throw new Error('missing RECOVER --token-cap line in:\n' + out);
  return Number(m[1]);
}

describe('A1: canonical step resolution and guarded step slicing (under-projection fix)', () => {
  test('invalid, sub-step, and label ids fail loudly in shipStepSlice, segment, segmentEstimate, and smallRunSegment', () => {
    const h = fresh();
    const s = h.sb(['start', '--record', h.record(), '--mode', 'observe', '--reading', '1000000']);
    const l = h.ledger(h.field(s.out, 'BUDGET_RUN', 'ledger'));
    const p = projector(l);

    for (const bad of ['9.2', 'preflight', 'dispatch:specialist', '99', '']) {
      expect(() => shipStepSlice(bad, '22')).toThrow(/not a ship step id/);
      expect(() => p.segment(bad, '22')).toThrow(/not a ship step id/);
      expect(() => segmentEstimate(cal, 'capy-tokens', bad, '22')).toThrow(/not a ship step id/);
      expect(() => smallRunSegment(cal, bad, '22', 200_000)).toThrow(/not a ship step id/);
    }
    expect(() => shipStepSlice('6', 'bogus')).toThrow(/not a ship step id/);
    expect(() => nextShipStep('9.2')).toThrow(/not a ship step id/);

    // Valid controls
    expect(shipStepSlice('9', '22')[0]).toBe('9');
    expect(shipStepSlice('9', '22').at(-1)).toBe('22');
    expect(shipStepSlice('22', '22')).toEqual(['22']);
    expect(shipStepSlice('12', '9')).toEqual([]);
    expect(canonicalStep('9.2')).toBe('9');
    expect(canonicalStep('9.2.1')).toBe('9');
    expect(canonicalStep('6.5')).toBe('6.5');
    expect(canonicalStep('6.5.1')).toBe('6.5');
    expect(canonicalStep('preflight')).toBeNull();
    expect(nextShipStep('6.5')).toBe('7');
    expect(nextShipStep('9')).toBe('10');
    expect(nextShipStep('22')).toBeNull();
  });

  test('note --step 9.2 and note --step 6 --label preflight project remaining steps instead of collapsing to Step 22', () => {
    const used = 77_114_490;
    const base = 1_000_000;

    // Failing inputs: sub-step 9.2 and --label preflight
    for (const [args, wantStep, wantNext, wantFrom] of [
      [['--step', '9.2'], '9', '10', '10'],
      [['--step', '6', '--label', 'preflight'], '6', '6.5', '6.5'],
    ] as const) {
      const h = fresh();
      const s = h.sb(['start', '--record', h.record(), '--mode', 'observe', '--token-cap', '50M', '--reading', String(base)]);
      const ledgerFile = h.field(s.out, 'BUDGET_RUN', 'ledger');
      const run = h.field(s.out, 'BUDGET_RUN', 'id');
      const p = projector(h.ledger(ledgerFile));
      const stop = h.sb(['note', '--run', run, ...args, '--reading', String(base + used)]);
      expect(stop.code).toBe(3);
      expect(stop.out).toContain(`STOP: reason=budget_exhausted spent=${used} reserved=0 unknown=0 admission_cap=${EXPLICIT_CAP} next=${wantNext} projected=0`);
      const expected = used + p.segment(wantFrom, '22');
      expect(recoverCap(stop.out)).toBe(expected);
      expect(recoverCap(stop.out)).toBeGreaterThan(used + p.segment('22', '22'));
      expect(h.ledger(ledgerFile).stopped).toMatchObject({ reason: 'budget_exhausted', step: wantStep, next: wantNext });
    }

    // Valid control: canonical step 10 with no label advances to 11
    const h = fresh();
    const s = h.sb(['start', '--record', h.record(), '--mode', 'observe', '--token-cap', '50M', '--reading', String(base)]);
    const ledgerFile = h.field(s.out, 'BUDGET_RUN', 'ledger');
    const run = h.field(s.out, 'BUDGET_RUN', 'id');
    const p = projector(h.ledger(ledgerFile));
    const stop = h.sb(['note', '--run', run, '--step', '10', '--reading', String(base + used)]);
    expect(stop.code).toBe(3);
    expect(recoverCap(stop.out)).toBe(used + p.segment('11', '22'));

    // Direct stopLines defense-in-depth: non-canonical next falls back to canonical step instead of slicing -1
    const directLedger = h.ledger(ledgerFile);
    directLedger.stopped = undefined;
    const directOut = stopLines(directLedger, { call: null, next: 'preflight', step: '9', projected: 0, reason: 'budget_exhausted' }).join('\n');
    expect(recoverCap(directOut)).toBe(used + p.segment('9', '22'));
  });
});

describe('A2: completed-step advance and accurate observe-mode stop detail', () => {
  test('note --step 22 adds 0 remaining tokens and observe stop detail reports observed totals instead of admission reserve', () => {
    const h = fresh();
    const base = 1_000_000;
    const used = 77_114_490;
    // Default observe run without --token-cap continues cleanly past 77M and 150M tokens
    const hDefault = fresh();
    const sDefault = hDefault.sb(['start', '--record', hDefault.record(), '--mode', 'observe', '--reading', String(base)]);
    expect(sDefault.code).toBe(0);
    expect(hDefault.field(sDefault.out, 'BUDGET', 'admission_cap')).toBe('none');
    const runDefault = hDefault.field(sDefault.out, 'BUDGET_RUN', 'id');
    const okOver = hDefault.sb(['note', '--run', runDefault, '--step', '22', '--reading', String(base + 150_000_000)]);
    expect(okOver.code).toBe(0);
    expect(hDefault.field(okOver.out, 'BUDGET', 'verdict')).toBe('continue');

    // Explicit caller-supplied --token-cap stops cleanly at Step 22 with 0 remaining tokens
    const s = h.sb(['start', '--record', h.record(), '--mode', 'observe', '--token-cap', '50M', '--reading', String(base)]);
    expect(s.code).toBe(0);
    const run = h.field(s.out, 'BUDGET_RUN', 'id');
    const stop = h.sb(['note', '--run', run, '--step', '22', '--reading', String(base + used)]);
    expect(stop.code).toBe(3);
    expect(stop.out).toContain(`STOP: reason=budget_exhausted spent=${used} reserved=0 unknown=0 admission_cap=${EXPLICIT_CAP} next=- projected=0`);
    expect(stop.out).toContain(`observed used ${used} + unknown 0 exceeded cap ${EXPLICIT_CAP} after Step 22`);
    expect(stop.out).not.toMatch(/needs 0 \+ reserve/);
    expect(recoverCap(stop.out)).toBe(used);
  });

  test('note --step 6.5 advances from to Step 7 (does not re-price Step 6.5) while admit check still prices upcoming Step 6.5', () => {
    const base = 1_000_000;
    const used = 77_114_490;

    // Failing input: observe note after Step 6.5
    const hObs = fresh();
    const sObs = hObs.sb(['start', '--record', hObs.record(), '--mode', 'observe', '--token-cap', '50M', '--reading', String(base)]);
    const ledgerObs = hObs.field(sObs.out, 'BUDGET_RUN', 'ledger');
    const runObs = hObs.field(sObs.out, 'BUDGET_RUN', 'id');
    const pObs = projector(hObs.ledger(ledgerObs));
    const stopObs = hObs.sb(['note', '--run', runObs, '--step', '6.5', '--reading', String(base + used)]);
    expect(stopObs.code).toBe(3);
    expect(stopObs.out).toContain(`observed used ${used} + unknown 0 exceeded cap ${EXPLICIT_CAP} after Step 6.5`);
    expect(stopObs.out).not.toMatch(/needs 0 \+ reserve/);
    expect(pObs.segment('7', '22')).toBe(129_870_000);
    expect(recoverCap(stopObs.out)).toBe(used + 129_870_000);

    // Valid control 1: observe note under cap advances next=7 and continues
    const hUnder = fresh();
    const sUnder = hUnder.sb(['start', '--record', hUnder.record(), '--mode', 'observe', '--reading', String(base)]);
    const ok = hUnder.sb(['note', '--run', hUnder.field(sUnder.out, 'BUDGET_RUN', 'id'), '--step', '6.5', '--reading', String(base + 5_000_000)]);
    expect(ok.code).toBe(0);
    expect(hUnder.field(ok.out, 'BUDGET', 'next')).toBe('7');

    // Valid control 2: admit check --step 6 --next 6.5 preserves admission-mode projection detail and prices upcoming Step 6.5
    const hAdm = fresh();
    const sAdm = hAdm.sb(['start', '--record', hAdm.record(), '--token-cap', '10M', '--reading', '0']);
    const runAdm = hAdm.field(sAdm.out, 'BUDGET_RUN', 'id');
    const ledgerAdm = hAdm.field(sAdm.out, 'BUDGET_RUN', 'ledger');
    const stopAdm = hAdm.sb(['check', '--run', runAdm, '--step', '6', '--next', '6.5', '--reading', '6000000']);
    expect(stopAdm.code).toBe(3);
    const pAdm = projector(hAdm.ledger(ledgerAdm));
    const step65 = pAdm.project({ kind: 'step', step: '6.5' }).tokens;
    expect(stopAdm.out).toContain(`next 6.5 needs ${step65} + reserve ${pAdm.reserve}`);
    expect(recoverCap(stopAdm.out)).toBe(6_000_000 + pAdm.segment('6.5', '22') + pAdm.reserve);

    // Owner-only resume authority remains enforced
    const noApproval = hObs.sb(['resume', '--record', hObs.ledger(ledgerObs).record!, '--token-cap', String(recoverCap(stopObs.out)), '--reading', String(base + used)]);
    expect(noApproval.code).toBe(2);
    expect(noApproval.err).toContain('--approved-by');
  });
});

describe('A3: 0 admission reserve in observe mode while preserving end-to-end admit-mode RECOVER reserve', () => {
  test('observe mode adds 0 admission reserve while admit mode RECOVER cap admits every remaining step through Step 22', () => {
    // Failing input (observe mode): note --step 15 adds 0 admission reserve (drops spurious p.reserve)
    const hObs = fresh();
    const sObs = hObs.sb(['start', '--record', hObs.record(), '--mode', 'observe', '--token-cap', '10M', '--reading', '0']);
    const runObs = hObs.field(sObs.out, 'BUDGET_RUN', 'id');
    const ledgerObs = hObs.field(sObs.out, 'BUDGET_RUN', 'ledger');
    const stopObs = hObs.sb(['note', '--run', runObs, '--step', '15', '--reading', '12000000']);
    expect(stopObs.code).toBe(3);
    const pObs = projector(hObs.ledger(ledgerObs));
    expect(pObs.reserve).toBe(DEFAULT_TAIL + K.stop_overhead);
    expect(recoverCap(stopObs.out)).toBe(12_000_000 + pObs.segment('16', '22'));

    // Regression guard (admit mode): resuming at next=20 with the printed RECOVER cap admits steps 20, 21, and 22 at steady per-step spend
    const hAdm = fresh();
    const recAdm = hAdm.record();
    const sAdm = hAdm.sb(['start', '--record', recAdm, '--token-cap', '12M', '--reading', '0']);
    expect(sAdm.code).toBe(0);
    const runAdm = hAdm.field(sAdm.out, 'BUDGET_RUN', 'id');
    const ledgerAdm = hAdm.field(sAdm.out, 'BUDGET_RUN', 'ledger');
    // Complete Step 19 at prior spend (2.25M) so calibration holds steady at 1.5x headroom, then hit cap before Step 20
    expect(hAdm.sb(['check', '--run', runAdm, '--step', '18', '--next', '19', '--reading', '2250000']).code).toBe(0);
    const stopAdm = hAdm.sb(['check', '--run', runAdm, '--step', '19', '--next', '20', '--reading', '4500000']);
    expect(stopAdm.code).toBe(3);
    const pAdm = projector(hAdm.ledger(ledgerAdm));
    const capAdm = recoverCap(stopAdm.out);
    expect(capAdm).toBe(4_500_000 + pAdm.segment('20', '22') + pAdm.reserve);
    const resAdm = hAdm.sb(['resume', '--record', recAdm, '--token-cap', String(capAdm), '--approved-by', 'owner', '--words', 'finish remaining steps', '--reading', '4500000']);
    expect(resAdm.code, resAdm.out + resAdm.err).toBe(0);

    // Step through 20 -> 21 -> 22 spending 2.25M per step (below the 3.38M scaled projection); every admission must succeed without a second stop
    let reading = 4_500_000;
    for (const [prev, next] of [['19', '20'], ['20', '21'], ['21', '22']] as const) {
      const check = hAdm.sb(['check', '--run', runAdm, '--step', prev, '--next', next, '--reading', String(reading)]);
      expect(check.code, `step ${next}: ${check.out}${check.err}`).toBe(0);
      expect(hAdm.field(check.out, 'BUDGET', 'verdict')).toBe('continue');
      reading += 2_250_000;
    }

    // Completed Step 22 in admit mode (from === null) adds 0 tail cost once Step 22 settles
    const doneLedger = hAdm.ledger(ledgerAdm);
    doneLedger.stopped = undefined;
    for (const r of doneLedger.reservations) r.state = 'settled';
    const doneOut = stopLines(doneLedger, { call: null, next: '-', step: '22', projected: 0, reason: 'budget_exhausted', completed: true, observed: true }).join('\n');
    expect(recoverCap(doneOut)).toBe(9_000_000);
  });
});

describe('A4: lapsed reattach derives completed step from notes or steps_done', () => {
  test('lapsed observe reattach after note --step 15 stops at Step 15 -> next 16 instead of projecting from Step 1', async () => {
    const { changeRunRecord } = await import('../lib/ship-run-record');
    const h = fresh();
    const record = h.record();
    const base = 1_000_000;
    const first = h.sb(['start', '--record', record, '--mode', 'observe', '--token-cap', '50M', '--reading', String(base)]);
    const run = h.field(first.out, 'BUDGET_RUN', 'id');
    const ledgerFile = h.field(first.out, 'BUDGET_RUN', 'ledger');
    expect(changeRunRecord(h.repo, 'preflight', run).ok).toBe(true);
    expect(h.sb(['note', '--record', record, '--step', '15', '--reading', String(base + 45_000_000)]).code).toBe(0);

    const used = 77_114_490;
    const p = projector(h.ledger(ledgerFile));
    const reattached = h.sb(['start', '--record', record, '--mode', 'observe', '--reading', String(base + used)]);
    expect(reattached.code, reattached.out + reattached.err).toBe(3);
    expect(h.field(reattached.out, 'BUDGET_RUN', 'id')).toBe(run);
    expect(reattached.out).toContain(`STOP: reason=budget_exhausted spent=${used} reserved=0 unknown=0 admission_cap=${EXPLICIT_CAP} next=16 projected=0`);
    expect(reattached.out).toContain(`observed used ${used} + unknown 0 exceeded cap ${EXPLICIT_CAP} after Step 15`);
    expect(recoverCap(reattached.out)).toBe(used + p.segment('16', '22'));
    expect(recoverCap(reattached.out)).toBeLessThan(used + p.segment('1', '22'));
    expect(h.ledger(ledgerFile).stopped).toMatchObject({ reason: 'budget_exhausted', step: '15', next: '16' });
  });

  test('lapsed reattach falls back to steps_done when notes are empty, handles Step 22 as 0 remaining, and keeps Step 1 on fresh runs', async () => {
    const { changeRunRecord } = await import('../lib/ship-run-record');
    const fs = await import('node:fs');

    // Failing input: ledger with steps_done=['14', '15'] and no notes
    const hSteps = fresh();
    const recSteps = hSteps.record();
    const sSteps = hSteps.sb(['start', '--record', recSteps, '--mode', 'observe', '--token-cap', '10M', '--reading', '1000000']);
    const runSteps = hSteps.field(sSteps.out, 'BUDGET_RUN', 'id');
    const ledSteps = hSteps.field(sSteps.out, 'BUDGET_RUN', 'ledger');
    expect(changeRunRecord(hSteps.repo, 'preflight', runSteps).ok).toBe(true);
    const lData = hSteps.ledger(ledSteps);
    lData.steps_done = ['14', '15'];
    fs.writeFileSync(ledSteps, JSON.stringify(lData, null, 2));
    const pSteps = projector(lData);
    const rSteps = hSteps.sb(['start', '--record', recSteps, '--mode', 'observe', '--reading', '15000000']);
    expect(rSteps.code).toBe(3);
    expect(hSteps.ledger(ledSteps).stopped).toMatchObject({ step: '15', next: '16' });
    expect(recoverCap(rSteps.out)).toBe(14_000_000 + pSteps.segment('16', '22'));

    // Edge case: lapsed after Step 22 adds 0 remaining
    const hDone = fresh();
    const recDone = hDone.record();
    const sDone = hDone.sb(['start', '--record', recDone, '--mode', 'observe', '--token-cap', '10M', '--reading', '1000000']);
    const runDone = hDone.field(sDone.out, 'BUDGET_RUN', 'id');
    expect(changeRunRecord(hDone.repo, 'preflight', runDone).ok).toBe(true);
    expect(hDone.sb(['note', '--record', recDone, '--step', '22', '--reading', '5000000']).code).toBe(0);
    const rDone = hDone.sb(['start', '--record', recDone, '--mode', 'observe', '--reading', '15000000']);
    expect(rDone.code).toBe(3);
    expect(recoverCap(rDone.out)).toBe(14_000_000);

    // Mixed case: when both notes and steps_done exist and steps_done is ahead, pick the later step by SHIP_STEPS index
    const hMixed = fresh();
    const recMixed = hMixed.record();
    const sMixed = hMixed.sb(['start', '--record', recMixed, '--mode', 'observe', '--token-cap', '10M', '--reading', '1000000']);
    const runMixed = hMixed.field(sMixed.out, 'BUDGET_RUN', 'id');
    const ledMixed = hMixed.field(sMixed.out, 'BUDGET_RUN', 'ledger');
    expect(changeRunRecord(hMixed.repo, 'preflight', runMixed).ok).toBe(true);
    expect(hMixed.sb(['note', '--record', recMixed, '--step', '16', '--reading', '5000000']).code).toBe(0);
    const lMixed = hMixed.ledger(ledMixed);
    lMixed.steps_done = ['16', '17', '18', '19'];
    fs.writeFileSync(ledMixed, JSON.stringify(lMixed, null, 2));
    const pMixed = projector(lMixed);
    const rMixed = hMixed.sb(['start', '--record', recMixed, '--mode', 'observe', '--reading', '15000000']);
    expect(rMixed.code).toBe(3);
    expect(hMixed.ledger(ledMixed).stopped).toMatchObject({ step: '19', next: '20' });
    expect(recoverCap(rMixed.out)).toBe(14_000_000 + pMixed.segment('20', '22'));

    // Valid control: fresh run with no notes and no steps_done still projects from Step 1
    const hFresh = fresh();
    const recFresh = hFresh.record();
    const sFresh = hFresh.sb(['start', '--record', recFresh, '--mode', 'observe', '--token-cap', '10M', '--reading', '1000000']);
    const runFresh = hFresh.field(sFresh.out, 'BUDGET_RUN', 'id');
    const ledFresh = hFresh.field(sFresh.out, 'BUDGET_RUN', 'ledger');
    expect(changeRunRecord(hFresh.repo, 'preflight', runFresh).ok).toBe(true);
    const pFresh = projector(hFresh.ledger(ledFresh));
    const rFresh = hFresh.sb(['start', '--record', recFresh, '--mode', 'observe', '--reading', '15000000']);
    expect(rFresh.code).toBe(3);
    expect(hFresh.ledger(ledFresh).stopped).toMatchObject({ step: '1', next: '1' });
    expect(rFresh.out).toContain('observed used 14000000 + unknown 0 exceeded cap 10000000 before Step 1');
    expect(recoverCap(rFresh.out)).toBe(14_000_000 + pFresh.segment('1', '22'));
  });
});

describe('Oversized dispatch RECOVER and missing-start credits baseline', () => {
  test('admit-mode RECOVER for an oversized dispatch keeps remaining steps after the dispatch step plus one reserve', () => {
    // Failing input: 8-reader dispatch at Step 11 on estimate meter exceeds segment(11..22)
    const h = fresh();
    const rec = h.record();
    const s = h.sb(['start', '--record', rec, '--meter', 'estimate', '--token-cap', '10M']);
    expect(s.code).toBe(0);
    const run = h.field(s.out, 'BUDGET_RUN', 'id');
    const led = h.field(s.out, 'BUDGET_RUN', 'ledger');
    const roles = Array.from({ length: 8 }, () => 'adversarial-native').join(',');
    const stop = h.sb(['check', '--run', run, '--step', '11', '--next', `dispatch:${roles}`]);
    expect(stop.code).toBe(3);
    const lAfter = h.ledger(led);
    const p = projector(lAfter);
    const batchProj = p.project({ kind: 'dispatch', roles: Array.from({ length: 8 }, () => 'adversarial-native') }).tokens;
    const expectedCap = lAfter.estimate_used + batchProj + p.segment('11.5', '22') + p.reserve;
    expect(recoverCap(stop.out)).toBe(expectedCap);

    // Resuming with RECOVER admits the 8-reader batch AND Step 11.5 right after it settles at projection
    const res = h.sb(['resume', '--record', rec, '--token-cap', String(expectedCap), '--approved-by', 'owner', '--words', 'cover batch and remaining steps']);
    expect(res.code, res.out + res.err).toBe(0);
    const batchAdmit = h.sb(['check', '--run', run, '--step', '11', '--next', `dispatch:${roles}`]);
    expect(batchAdmit.code, batchAdmit.out + batchAdmit.err).toBe(0);
    const resId = h.field(batchAdmit.out, 'RESERVATION', 'id');
    expect(h.sb(['settle', '--run', run, '--reservation', resId]).code).toBe(0);
    const step115 = h.sb(['check', '--run', run, '--step', '11', '--next', '11.5']);
    expect(step115.code, step115.out + step115.err).toBe(0);
    expect(h.field(step115.out, 'BUDGET', 'verdict')).toBe('continue');

    // Valid control: normal 1-reader dispatch at Step 11 stays at segment(11..22) + reserve (no double-count)
    const hNorm = fresh();
    const sNorm = hNorm.sb(['start', '--record', hNorm.record(), '--meter', 'estimate', '--token-cap', '10M']);
    const runNorm = hNorm.field(sNorm.out, 'BUDGET_RUN', 'id');
    const ledNorm = hNorm.field(sNorm.out, 'BUDGET_RUN', 'ledger');
    const stopNorm = hNorm.sb(['check', '--run', runNorm, '--step', '11', '--next', 'dispatch:adversarial-native']);
    expect(stopNorm.code).toBe(3);
    const lNorm = hNorm.ledger(ledNorm);
    const pNorm = projector(lNorm);
    expect(recoverCap(stopNorm.out)).toBe(lNorm.estimate_used + pNorm.segment('11', '22') + pNorm.reserve);
  });

  test('note initializes a missing credits baseline from --dispatched-credits before applying --credits', () => {
    // Failing input: start omitted credits, then review note provides both --dispatched-credits and --credits
    const h = fresh();
    const rec = h.record();
    const s = h.sb(['start', '--record', rec, '--mode', 'observe', '--reading', '1000000', '--credits', '']);
    expect(s.code).toBe(0);
    const run = h.field(s.out, 'BUDGET_RUN', 'id');
    const note = h.sb([
      'note', '--run', run, '--step', '9.2',
      '--reading', '2000000', '--dispatched-at', '1500000',
      '--dispatched-credits', '11000', '--credits', '12000', '--readers', '2',
    ]);
    expect(note.code, note.out + note.err).toBe(0);
    expect(note.out).toMatch(/^NOTE: 9:9\.2 used=1000000 credits=1000 .*readers=2 readers_tokens=500000 readers_credits=1000$/m);
    const close = h.sb(['close', '--run', run, '--reading', '2000000', '--credits', '12000']);
    expect(close.code).toBe(0);
    expect(close.out).toContain('BUDGET_FINAL: used=1000000 credits=1000 ');

    // Valid control 1: start already had a credits baseline (10000) -> run total stays 2000, readers stay 1000
    const hBase = fresh();
    const sBase = hBase.sb(['start', '--record', hBase.record(), '--mode', 'observe', '--reading', '1000000', '--credits', '10000']);
    const runBase = hBase.field(sBase.out, 'BUDGET_RUN', 'id');
    const noteBase = hBase.sb([
      'note', '--run', runBase, '--step', '9.2',
      '--reading', '2000000', '--dispatched-at', '1500000',
      '--dispatched-credits', '11000', '--credits', '12000', '--readers', '2',
    ]);
    expect(noteBase.code).toBe(0);
    expect(noteBase.out).toMatch(/^NOTE: 9:9\.2 used=1000000 credits=2000 .*readers=2 readers_tokens=500000 readers_credits=1000$/m);

    // Valid control 2: inverted before > after credits is still rejected cleanly without mutating the ledger
    const hBad = fresh();
    const sBad = hBad.sb(['start', '--record', hBad.record(), '--mode', 'observe', '--reading', '1000000']);
    const runBad = hBad.field(sBad.out, 'BUDGET_RUN', 'id');
    const bad = hBad.sb([
      'note', '--run', runBad, '--step', '9.2',
      '--reading', '2000000', '--dispatched-at', '1500000',
      '--dispatched-credits', '12000', '--credits', '11000', '--readers', '2',
    ]);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('BUDGET_READING_REJECTED');
  });
});

describe('SHIP_STEPS invariant guard', () => {
  test('every canonical step except the final step advances to the next SHIP_STEPS entry', () => {
    for (let i = 0; i < SHIP_STEPS.length - 1; i++) {
      expect(nextShipStep(SHIP_STEPS[i]!)).toBe(SHIP_STEPS[i + 1]!);
    }
    expect(nextShipStep(SHIP_STEPS.at(-1)!)).toBeNull();
  });
});
