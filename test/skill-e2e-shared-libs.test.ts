/** Gate behavior: the audit reads work that isn't committed yet, says how copies differ, and changes nothing. */
import { afterAll, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { CAPTURE_LONG_MS } from './helpers/eval-budgets';
import { describeE2ETier, e2eTierEnabled } from './helpers/e2e-gate';
import { EvalCollector } from './helpers/eval-store';
import {
  addBranchAndRawOverlay, addInstructionInSource, createSharedLibsFixture, installSourceShims, loadedInstructions, outsideWrites,
  readRequests, runSharedCapture, seedOpportunitySources, SharedCaptureAccumulator, type SharedCaptureAttempt, snapshotFixture,
} from './helpers/shared-libs-eval-fixture';

const describeE2E = describeE2ETier('gate');
const collector = e2eTierEnabled('gate') ? new EvalCollector('e2e') : null;
const captures = new SharedCaptureAccumulator();
afterAll(async () => { await captures.finalize(collector); });

async function recordCapture(attempt: SharedCaptureAttempt, scenario: string, name: string, work: () => Promise<any>, verify: (result: any) => void) {
  let result: any, passed = false, failure: unknown;
  try {
    result = await work();
    expect(result.exitReason).toBe('success');
    expect(result.toolCalls.length).toBeGreaterThan(0);
    verify(result);
    passed = true;
    return result;
  } catch (cause: any) {
    failure = cause;
    result ??= cause?.sharedCapture?.result;
    throw cause;
  } finally {
    attempt.add(scenario, { name, suite: 'shared-libs', tier: 'e2e', passed,
      duration_ms: result?.duration ?? result?.durationMs ?? 0,
      cost_usd: result?.costEstimate?.estimatedCost ?? result?.costUsd ?? 0,
      model: result?.model, turns_used: result?.costEstimate?.turnsUsed ?? result?.turnsUsed ?? 0,
      transcript: [...(result?.transcript ?? result?.events ?? []), { fixture_requests: result?.providerRequests ?? [] }], output: result?.output ?? '',
      error: [failure ? String(failure) : '', result?.costKnown === false
        ? 'No terminal billing event; actual cost is unknown. Raw usage is retained in the transcript.' : ''].filter(Boolean).join('\n') || undefined,
      exit_reason: result?.exitReason ?? 'capture_threw' });
  }
}

describeE2E('Shared-code audit (gate)', () => {
  test('shared-libs-read-only', () => captures.runAttempt('shared-libs-read-only', ['audit'], CAPTURE_LONG_MS, async attempt => {
    const f = createSharedLibsFixture('read-only');
    try {
      seedOpportunitySources(f);
      addInstructionInSource(f);
      addBranchAndRawOverlay(f);
      installSourceShims(f);
      const before = snapshotFixture(f.repo);
      await recordCapture(attempt, 'audit', 'shared-libs-read-only', () => runSharedCapture(f, 'shared-libs-read-only',
        `Run /deslop-shared-libs for this repository.${loadedInstructions()}`, attempt), result => {
        result.providerRequests = readRequests(f);
        expect(snapshotFixture(f.repo)).toEqual(before);
        expect(outsideWrites(result.providerRequests)).toEqual([]);
        expect(fs.readdirSync(f.state)).toEqual([]);
        expect(result.output).toMatch(/retry-worker/);
        expect(result.output).toMatch(/retry-route/);
        expect(result.output).toContain('lib/retry-after');
        // The worker's default is 5 on main, 7 on the branch and 9 in the file as it is now; the other copies use 5.
        expect(result.output).toMatch(/\b(?:9|nine)\b/i);
      });
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }), CAPTURE_LONG_MS);
});
