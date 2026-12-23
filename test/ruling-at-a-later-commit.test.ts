/**
 * What a ruling is worth after the commit it was made on (docs/review-policy.md#ruling-at-a-later-commit): one that names a test counts
 * while that test passes, and any other while the finding's files are unchanged.
 *
 * Each case drives the real commands in a throwaway repository. No model runs.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { unresolvedCapStopAt } from '../lib/branch-review-rounds';
import { rerunFindingProofs } from '../lib/finding-proof-log';
import { namedTest } from '../lib/ruled-notes';
import { branch, critical, PRIVACY, removeBranches, type Branch } from './helpers/finding-closure-fixture';

removeBranches({ GSTACK_SESSION_KIND: 'unattended' });
const onPosix = process.platform === 'win32' ? describe.skip : describe;
const TEST = 'test/three.test.ts';
const asks = (value: string) => `import { expect, test } from 'bun:test';\nimport { three } from '../src/app';\ntest('three keeps the last row', () => { expect(three).toBe('${value}'); });\n`;
const refusal = (b: Branch) => { const s = unresolvedCapStopAt(b.work, b.env, { head: b.head(), base: 'main' }); return s.blocked ? s.reason : ''; };
const rerun = (b: Branch) => rerunFindingProofs(b.work, b.env, 'main');
const commit = (b: Branch, file: string, text: string) => { b.put(file, text); b.git('add', '-A'); b.git('commit', '-qm', 'change'); };
const runs = (b: Branch) => { const f = path.join(path.dirname(b.log()), 'ruled-test-runs.jsonl'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map(l => JSON.parse(l).result) : []; };
function ruled(reason: string, fixed = true): Branch {
  const b = branch();
  b.review([critical]);
  if (fixed) { b.put('src/app.ts', b.app('fixed')); commit(b, TEST, asks('fixed')); }
  const r = b.bin('gstack-approvals', 'rule', '--finding', PRIVACY, '--head', b.head(), '--reason', reason, '--words', 'agreed', '--by', 'Pat Owner');
  expect(r.status, r.err).toBe(0);
  expect(refusal(b)).toBe('');
  return b;
}
const FIXED = `fixed at this commit. Test: ${TEST}, three keeps the last row. Passed on: this commit. Proof: the run`;

onPosix('a ruling that names a test', () => {
  test('counts at each later commit where that test passes, run once for each, and a receipt is written there', () => {
    const b = ruled(FIXED);
    commit(b, 'src/other.ts', 'export const other = 3;\n');
    expect(refusal(b)).toContain(`rests on ${TEST}, which has not run at ${b.head().slice(0, 12)}; gstack-ship-queue ready runs it there`);
    expect(rerun(b)).toEqual([`RULING_TEST_RERUN: ${PRIVACY} test=${TEST} passes at ${b.head().slice(0, 12)}, so the ruling at ${b.git('rev-parse', '--short=12', 'HEAD~1')} still counts`]);
    expect([rerun(b), refusal(b), runs(b)]).toEqual([[], '', ['pass']]);
    const r = b.ship({ body: `\n${b.bin('gstack-approvals', 'rulings').out}` });
    expect(r.written, r.err).toBe(true);
    expect(b.bin('gstack-ship-receipt', 'verify', '--body', path.join(b.root, 'body.md')).status).toBe(0);
    expect(fs.readFileSync(path.join(b.root, 'body.md'), 'utf8')).not.toContain('"covers"');
    expect(runs(b)).toEqual(['pass']);
  }, 240_000);

  test('stops counting when the fix goes, even if the test was edited to match, and no receipt is written', () => {
    const b = ruled(FIXED);
    b.put('src/app.ts', b.app('broken'));
    commit(b, TEST, asks('broken'));
    expect(rerun(b)[0]).toContain(`RULING_LAPSED: ${PRIVACY} test=${TEST} fails at ${b.head().slice(0, 12)}: "three keeps the last row" fails (${TEST} as it was at`);
    expect([rerun(b), runs(b)]).toEqual([[], ['fail']]);
    expect(refusal(b)).toContain('so the fix is no longer there');
    const r = b.ship({ refused: true });
    expect([r.written, r.err.includes(PRIVACY)], r.err).toEqual([false, true]);
  }, 240_000);

  test('says why it cannot run and what to do, and is tried again', () => {
    const b = ruled(FIXED), text = asks('fixed');
    b.git('rm', '-q', TEST); b.git('commit', '-qm', 'drop the test');
    expect(rerun(b)[0]).toContain(`cannot run at ${b.head().slice(0, 12)}: ${TEST} is gone from ${b.head().slice(0, 12)}; put it back, or record another test: gstack-review-log --fixed '${PRIVACY}'`);
    expect(refusal(b)).toContain('is gone from');
    expect(rerun(b)).toHaveLength(1);
    commit(b, TEST, text);
    expect([rerun(b).length, refusal(b)]).toEqual([1, '']);

    const c = ruled('does not happen. Test: make check. Passed on: this commit. Proof: the run', false);
    commit(c, 'src/other.ts', 'export const other = 3;\n');
    expect(rerun(c)[0]).toContain('make check is not a file in this repository; record a test file gstack can run');
    expect(refusal(c)).toContain(PRIVACY);

    const d = ruled(FIXED.replace(TEST, 'test/needs.test.ts'));
    commit(d, 'test/needs.test.ts', `import 'a-package-nobody-installed';\n${text}`);
    expect(rerun(d)[0]).toContain("something it needs is missing on this machine; install this repository's dependencies");
  }, 300_000);
});

onPosix('a ruling that names no test', () => {
  test("counts while the finding's files are unchanged, and stops when they change", () => {
    const b = ruled('the owner accepts it', false);
    commit(b, 'src/other.ts', 'export const other = 3;\n');
    expect([refusal(b), rerun(b)]).toEqual(['', []]);
    commit(b, 'src/app.ts', b.app('worse'));
    expect(refusal(b)).toContain(`the ruling on ${PRIVACY} covered src/app.ts as of ${b.git('rev-parse', '--short=12', 'HEAD~2')}, and that changed by ${b.head().slice(0, 12)}`);
    expect(b.bin('gstack-approvals', 'rulings').out).toBe('RULED_NOTES: none\n');
    expect(b.ship({ refused: true }).written).toBe(false);
  }, 240_000);
});

onPosix('a finding only a recorded test closed', () => {
  test('ships without another review of the fix', () => {
    const b = branch();
    b.review([critical]);
    b.put('src/app.ts', b.app('fixed')); commit(b, TEST, asks('fixed'));
    expect(refusal(b)).toContain(PRIVACY);
    expect(b.bin('gstack-review-log', '--fixed', PRIVACY, '--test', TEST).status).toBe(0);
    expect(refusal(b)).toBe('');
    const r = b.ship();
    expect(r.err).not.toContain('RECEIPT_BLOCKER_OPEN');
  }, 240_000);
});

test('the test a reason names is read from the wording rulings use', () => {
  expect([FIXED, 'does not happen. Test: bun test test/a.test.ts. Passed on: x. Proof: y', 'fixed. Test: test/a.test.ts::drops a row. Failed on: x', 'Not testable: a race. Confirmed in: the review', 'the owner accepts it', 'does not happen. Test: make check. Passed on: x'].map(namedTest))
    .toEqual([TEST, 'test/a.test.ts', 'test/a.test.ts', undefined, undefined, 'make check']);
});
