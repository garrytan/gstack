import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isRetiredReader } from '../lib/code-reviewers';
import { verifyUnfetchedReceiptDepth } from '../lib/merge-queue/provider-helpers';
import { unresolvedCapStopAt } from '../lib/branch-review-rounds';
import { CHECK_IDS } from '../lib/pregate';
import { planReview, scanNumbers, type PlanInput } from '../lib/review-depth';
import { DEFAULT_POLICY, MERGE_KEY_VERSION } from '../lib/ship-policy';
import { releaseReviewProblem } from '../lib/review-eligibility';
import { ready, type QueueContext } from '../lib/ship-queue';
import { landDirect, verifyPin } from '../lib/ship-queue-land-direct';
import { shippedBody } from './helpers/ship-queue-train-fixture';
import { cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';

const BOTH = ['outside-voice', 'red-team'];

describe.skipIf(process.platform === 'win32')('code review runs only the red team and the outside voice', () => {

  test('published numbers nothing shows the outside voice read are read again', () => {
    const docs = scanNumbers({ 'docs/guide.md': ['Recall is 50% on the 100-question set.'] });
    for (const paths of [['docs/guide.md'], ['worker.ts', 'docs/guide.md']]) {
      const p = planReview({ paths, diffLines: 20, scope: {}, gateTagged: 0, consumed: [], numbers: docs, adversarialRan: true, history: { fullPasses: 1, last: 'full', fixedBlocking: true, rangeRuntimeLines: 0 } } as unknown as PlanInput);
      expect([p.numbers.publishes, p.dispatches.map(d => String(d.role)).sort()]).toEqual([true, BOTH]);
    }
  });

  test('a gate change with the outside voice off never waits for a reviewer nobody plans', () => {
    for (const history of [{ blockingOpen: true }, {}, { fixedBlocking: true, rangeRuntimeLines: 3 }]) {
      const p = planReview({ paths: ['bin/gstack-thing'], diffLines: 20, scope: {}, gateTagged: 1, consumed: [], numbers: scanNumbers({}), outsideOff: 'codex_reviews=disabled', history: { fullPasses: 1, last: 'full', ...history } } as unknown as PlanInput);
      expect([p.next.step === 'voices', p.dispatches.some(d => d.role === 'outside-voice')]).toEqual([false, false]);
    }
  });

  test('a fixed blocker in a docs change is read by the red team', () => {
    for (const history of [{ fixedBlocking: true, pass1Depth: 'full' }, { fixedBlocking: true, pass1Depth: 'light' }, { touchedGate: true }]) {
      const p = planReview({ paths: ['README.md'], diffLines: 10, scope: {}, numbers: scanNumbers({}), consumed: [], gateTagged: 0, adversarialRan: true, history: { fullPasses: 1, last: 'full', ...history } } as unknown as PlanInput);
      expect([p.class, p.next.step, p.dispatches.map(d => d.role)]).toEqual(['docs', 'full', ['red-team']]);
    }
  });

  describe('a review an older gstack started with its larger set', () => {
    test('its receipt needs no targeted reader in the merge queue, and a second try of a removed reader is a removed reader', () => {
      const h = 'a'.repeat(40);
      expect(verifyUnfetchedReceiptDepth({ head: h, gstack_version: '1.110.0.0', review_depth: { depth: 'full', class: 'gate', runtime_lines: 42, risk: ['auth'], detected: ['auth'], reasons: ['gate-class', 'risk:auth'], gate_scan: { head: h, tagged: 1 } } } as never, h, null)).toEqual([]);
      expect(['adversarial-native@2', 'specialist/security#1/2', 'targeted', 'red-team@2', 'outside-voice'].map(x => isRetiredReader(x))).toEqual([true, true, true, false, false]);
    });
  });
});
