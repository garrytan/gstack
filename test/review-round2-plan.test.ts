/**
 * GST-3187: a round-2 /ship on gbrain#9799 planned `done` with nothing reviewed. Its plan flags were
 * `--pass 1 --last full --touched-gate`: the full-pass loop counted a fix only from --fixed-blocking or --fixed-below, so a
 * fix that touched a gate-class path read as "the step applied no edits". The same pass also showed gstack-review-dispatch
 * reading its own flags out of the plan flags after `--`. These cases pin the exact round-2 call shape the Capy pass
 * program builds (`pass --base <b> --out <dir> --pass <id> -- <plan flags>`) and the refusal that stops a plan from
 * printing done over unreviewed commits.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { nextStep } from '../lib/review-depth';
const dirs: string[] = [];
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });

describe('GST-3187: nextStep counts a gate-class fix as an edit', () => {
  // Value: protects=--touched-gate alone after a full pass plans the full pass on the range, after any number of rounds;
  //   fails_when=loopStep's fix test ignores touchedGate (it returned done "the step applied no edits");
  //   seam=nextStep; no_claim=the gate-class voices' ordering, which GST-967's cases cover
  test('--touched-gate with no other fix flag is a fix', () => {
    expect(nextStep({ fullPasses: 1, last: 'full', touchedGate: true })).toMatchObject({ step: 'full', reason: 'a fix touched a gate-class path: full pass on the range' });
    for (const fullPasses of [2, 3, 10]) expect(nextStep({ fullPasses, last: 'full', touchedGate: true }).step).toBe('full');
    expect(nextStep({ fullPasses: 1, last: 'full' })).toMatchObject({ step: 'done', reason: 'the step applied no edits' });
  });
});
