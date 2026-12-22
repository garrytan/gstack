/**
 * A critical or blocking finding closes with a regression test that fails on the code it was raised on and passes on the commit being
 * shipped, with its owner's acceptance, or with a reviewer's reason that no test can show it (docs/review-policy.md#what-closes-a-finding).
 *
 * Every case drives the real commands in a throwaway repository and runs a real test on both sides of the fix. No model runs.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readBranchRoundSummary, unprovenFindingsAt } from '../lib/branch-review-rounds';
import { checkoutTree } from '../lib/review-brief';
import { branch, CORRECTNESS, critical, expectRefused, expectShips, note, PRIVACY, raised, removeBranches, type Branch } from './helpers/finding-closure-fixture';
import { readerAnswerRow, saveReaderAnswers } from './helpers/reviewer-answer';

removeBranches({ GSTACK_SESSION_KIND: 'unattended' });
const onPosix = process.platform === 'win32' ? describe.skip : describe;
const TEST = 'test/app.test.ts';
const asks = (value: string, more = '') => `import { expect, test } from 'bun:test';\nimport { three } from '../src/app';\ntest('three keeps the last row', () => { expect(three).toBe('${value}'); });\n${more}`;
const addTest = (b: Branch, text: string, file = TEST) => { b.put(file, text); b.git('add', '-A'); b.git('commit', '-qm', 'test'); };
const fixed = (b: Branch, value = 'fixed') => b.commit('src/app.ts', b.app(value));
const prove = (b: Branch, id = PRIVACY, claim = '--fixed', file = TEST) => b.bin('gstack-review-log', claim, id, '--test', file);
const rows = (b: Branch): Array<Record<string, any>> => fs.readFileSync(b.log(), 'utf8').trim().split('\n').map(l => JSON.parse(l));
const append = (b: Branch, row: Record<string, unknown>) => fs.appendFileSync(b.log(), `${JSON.stringify(row)}\n`);
const openIds = (b: Branch): string[] => unprovenFindingsAt(b.work, b.env, readBranchRoundSummary(b.work, b.env, { base: 'main' })!, { head: b.head(), base: 'main' }).map(f => f.finding);
/** A critical is raised, its fix and a test for it are committed, and a clean review that says nothing about it follows. */
function fixedWithTest(o: { value?: string } = {}): Branch {
  const b = branch();
  b.review([critical]);
  fixed(b);
  addTest(b, asks(o.value ?? 'fixed'));
  b.newRun();
  b.review([]);
  return b;
}

onPosix('a regression test closes a finding', () => {
  test('a fixed critical blocks until its test is recorded, and the row holds both results', () => {
    const b = fixedWithTest();
    expectRefused(b, PRIVACY);
    expect(b.plan().next.step).toBe('prove');
    expect(b.plan().next.reason).toContain(`gstack-review-log --fixed '${PRIVACY}' --test <test file>`);
    const r = prove(b);
    expect(r.status, r.err).toBe(0);
    expect(r.out).toContain(`FINDING_PROVED: ${PRIVACY} test=${TEST} fails at ${b.git('rev-parse', '--short=12', 'HEAD~2')} and passes at ${b.head().slice(0, 12)}: "three keeps the last row"`);
    const row = rows(b).at(-1)!;
    expect(row).toMatchObject({ skill: 'finding-proof', schema: 1, finding: PRIVACY, claim: 'fixed', test: { file: TEST, cases: ['three keeps the last row'] },
      before: { commit: b.git('rev-parse', 'HEAD~2'), tree: b.git('rev-parse', 'HEAD~2^{tree}'), failed: ['three keeps the last row'], passed: [] },
      after: { commit: b.head(), tree: b.git('rev-parse', 'HEAD^{tree}'), failed: [], passed: ['three keeps the last row'] } });
    expect(fs.readFileSync(row.before.output, 'utf8')).toContain('broken');
    expect(b.git('worktree', 'list').split('\n')).toHaveLength(1);
    expect(b.git('status', '--porcelain')).toBe('');
    expectShips(b);
    expect(fs.readFileSync(path.join(b.root, 'body.md'), 'utf8')).toContain('"closed_by_test"');
  }, 240_000);

  test('a later commit that takes the fix out reopens it, and putting the fix back closes it with nothing to remember', () => {
    const b = fixedWithTest();
    expect(prove(b).status).toBe(0);
    b.commit('src/app.ts', b.app('broken'), 'tidy');
    b.newRun();
    b.review([]);
    expectRefused(b, PRIVACY);
    b.commit('src/app.ts', b.app('fixed', 'half a dozen'));
    b.newRun();
    b.review([]);
    expectShips(b);
    expect(rows(b).filter(r => r.skill === 'finding-proof').map(r => r.after.commit)).toEqual([b.git('rev-parse', 'HEAD~2'), b.head()]);
  }, 300_000);

  test.each([
    ['passes on both commits', asks('fixed').replace('import { three }', "import * as fs from 'node:fs';\nimport { three }").replace("toBe('fixed')", 'toBeString()'), 'does not show the bug'],
    ['cannot load on the old code', `${asks('fixed').replace('../src/app', '../src/app')}import { added } from '../src/added';\ntest('added', () => { expect(added).toBe(1); });\n`, 'could not load at'],
    ['fails at HEAD too', asks('other'), 'fails at'],
  ])('a test that %s is refused and the finding stays open', (_name, text, why) => {
    const b = branch();
    b.review([critical]);
    b.put('src/added.ts', 'export const added = 1;\n');
    fixed(b);
    addTest(b, text);
    const r = prove(b), before = rows(b).length;
    expect(r.status).toBe(1);
    expect(r.err).toContain('FINDING_NOT_PROVED');
    expect(r.err).toContain(why);
    expect(rows(b)).toHaveLength(before);
    expect(openIds(b)).toEqual([PRIVACY]);
  }, 120_000);

  test('an id that holds two findings of one review needs a failing case for each', () => {
    const b = branch();
    b.review([critical, { ...critical, summary: 'the first row is shown to everyone' }]);
    fixed(b);
    addTest(b, asks('fixed'));
    expect(prove(b).err).toContain(`one review reported 2 findings under ${PRIVACY}`);
    expect(openIds(b)).toEqual([PRIVACY]);
    addTest(b, asks('fixed', "test('three hides the first row', () => { expect(three).not.toBe('broken'); });\n"));
    expect(prove(b).status).toBe(0);
    expect(openIds(b)).toEqual([]);
  }, 180_000);

  test('an uncommitted test, an id that is not open and a hand-typed result are refused', () => {
    const b = branch();
    b.review([critical]);
    fixed(b);
    b.put(TEST, asks('fixed'));
    expect(prove(b).err).toContain(`${TEST} is not committed at`);
    expect(prove(b, CORRECTNESS).err).toContain(`${CORRECTNESS} is not open at ${b.head().slice(0, 12)}; open: ${PRIVACY}`);
    const typed = b.bin('gstack-review-log', JSON.stringify({ skill: 'finding-proof', schema: 1, finding: PRIVACY }));
    expect(typed.status).toBe(1);
    expect(typed.err).toContain('gstack-review-log --fixed <finding id> --test <file>');
  }, 120_000);

  test('a finding raised again after its test was recorded needs that test on the newly reviewed code', () => {
    const b = fixedWithTest();
    expect(prove(b).status).toBe(0);
    expect(openIds(b)).toEqual([]);
    b.review([critical]);
    expect(openIds(b)).toEqual([PRIVACY]);
    expect(prove(b).err).toContain('does not show the bug');
  }, 180_000);

  test('a finding raised on uncommitted work says so when that code is gone', () => {
    const b = branch();
    b.put('src/app.ts', b.app('worse'));
    b.review([critical]);
    fixed(b);
    addTest(b, asks('fixed'));
    expect(prove(b).err).toContain('the review read uncommitted work');
  }, 120_000);
});

onPosix('what an author writes never closes a finding', () => {
  test('a row that marks it minor leaves it open', () => {
    const b = branch();
    b.review([critical]);
    b.review([note(PRIVACY, 'LOW')]);
    expectRefused(b, PRIVACY);
  }, 120_000);

  test('a critical a /review run logs as fixed needs its test, and so does one an older version logged', () => {
    const b = branch(), other = 'src/other.ts:1:correctness';
    b.review([]);
    const at = { skill: 'review', timestamp: new Date().toISOString(), commit: b.head().slice(0, 7), commit_full: b.head(), status: 'clean' };
    append(b, { ...at, findings: [{ ...raised(other, 'CRITICAL'), action: 'fixed' }] });
    expect(openIds(b)).toEqual([other]);
    b.ok('gstack-review-log', JSON.stringify({ skill: 'review', status: 'clean', findings: [{ ...critical, action: 'fixed' }] }));
    expect(openIds(b).sort()).toEqual([PRIVACY, other].sort());
    const refused = b.ship().err;
    expect(refused).toContain(other);
    expect(refused).toContain('gstack-review-log --fixed');
  }, 120_000);

  test('a failed review that only counts its blockers stays open until a row lists them', () => {
    const b = branch(), id = 'src/other.ts:1:correctness';
    b.review([]);
    const at = { skill: 'review', timestamp: new Date().toISOString(), commit: b.head().slice(0, 7), commit_full: b.head(), status: 'failed' };
    append(b, { ...at, critical: 2 });
    const [unlisted] = openIds(b);
    expect(unlisted).toStartWith(`review@${b.head().slice(0, 12)}-`);
    expect(b.ship().err).toContain(unlisted!);
    append(b, { ...at, critical: 1, findings: [raised(id, 'CRITICAL')] });
    expect(openIds(b)).toEqual([unlisted!, id]);
    append(b, { ...at, critical: 2, findings: [raised(id, 'CRITICAL'), critical] });
    expect(openIds(b).sort()).toEqual([PRIVACY, id].sort());
  }, 180_000);
});

onPosix("a reviewer's answer", () => {
  test('closes a fix only with a reason no test can show it', () => {
    const b = branch();
    b.review([critical]);
    fixed(b);
    expect(saveReaderAnswers(b, [PRIVACY], 'read the fixed code')).toContain(`EARLIER_NEEDS_TEST: ${PRIVACY}`);
    expect(openIds(b)).toEqual([PRIVACY]);
    saveReaderAnswers(b, [PRIVACY], 'untestable: | read the fixed code');
    expect(openIds(b)).toEqual([PRIVACY]);
    saveReaderAnswers(b, [PRIVACY], 'untestable: it only shows on the vendor\'s live service | src/app.ts:3 keeps every row');
    expect(openIds(b)).toEqual([]);
  }, 180_000);

  test('never closes a false alarm, and a run that shows it does not happen closes it alone', () => {
    const b = branch();
    b.review([critical]);
    for (const said of ['untestable: it is only a label | src/app.ts:3 is a label', 'not a bug | src/app.ts:3 is a label']) saveReaderAnswers(b, [PRIVACY], said);
    expect(openIds(b)).toEqual([PRIVACY]);
    addTest(b, asks('fixed'));
    expect(prove(b, PRIVACY, '--not-a-bug').err).toContain('does not show the finding is gone');
    expect(openIds(b)).toEqual([PRIVACY]);
    addTest(b, asks('broken'));
    const r = prove(b, PRIVACY, '--not-a-bug');
    expect(r.status, r.err).toBe(0);
    expect(openIds(b)).toEqual([]);
    b.newRun();
    b.review([]);
    expectShips(b);
    expect(fs.readFileSync(path.join(b.root, 'body.md'), 'utf8')).toContain(`"closed_by_test"`);
  }, 240_000);

  test('without that reason still closes it when gstack saved it before 2026-12-23T03:00Z, and not from then on or with no time of its own', () => {
    const b = branch(), earlier = '2026-12-22T12:00:00.000Z', from = '2026-12-23T03:00:00.000Z';
    b.review([critical]);
    fixed(b);
    const kept = fs.readFileSync(b.log()), tree = b.git('rev-parse', 'HEAD^{tree}');
    const reader = (timestamp?: string) => { const r = readerAnswerRow({ commit: b.head(), tree, timestamp: timestamp! }, [PRIVACY]); return { ...r, findings: r.findings.map(f => ({ ...f, untestable: undefined })) }; };
    const review = (timestamp: string | undefined, started_at: string | undefined) => ({
      skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', status: 'clean', completed: true, converged: true, issues_found: 0, critical: 0, commit: b.head().slice(0, 7), commit_full: b.head(), tree, wtree: tree, dirty: false,
      timestamp, review_binding: { state: 'verified', start_wtree: tree, end_wtree: tree, started_at }, findings: [b.closed(critical)],
    });
    for (const [row, closes] of [
      [reader('2026-12-23T02:59:59.000Z'), true], [reader(from), false], [reader(), false], [review(earlier, earlier), true], [review(from, earlier), false], [review(earlier, from), false], [review(earlier, undefined), false], [review(undefined, earlier), false],
    ] as Array<[Record<string, unknown>, boolean]>) {
      fs.writeFileSync(b.log(), kept);
      append(b, row);
      expect(openIds(b), JSON.stringify(row)).toEqual(closes ? [] : [PRIVACY]);
    }
    fs.writeFileSync(b.log(), kept);
    append(b, reader(earlier));
    b.newRun();
    b.review([]);
    expectShips(b);
  }, 180_000);
});

onPosix('an answer gstack cannot accept', () => {
  const collect = (b: Branch, name: string, reported: string, body: string) => {
    const out = path.join(b.root, name), reader = 'red-team', file = (f: string) => path.join(out, f), tree = checkoutTree(b.work);
    fs.mkdirSync(out);
    fs.writeFileSync(file('review-ledger.jsonl'), `${JSON.stringify({ event: 'rendered', reader, role: reader, name: null, sha256: '0'.repeat(64), workdir: b.work, tree, at: new Date().toISOString() })}\n`);
    fs.writeFileSync(file('reply.txt'), `${reported === 'none' ? '' : `REVIEWED_TREE: ${reported === 'current' ? tree : reported}\n`}\n${body}\n`);
    return b.bin('gstack-review-dispatch', 'collect', '--ledger', file('review-ledger.jsonl'), '--role', reader, '--output', file('reply.txt'), '--merged', file('merged.jsonl'));
  };
  const clean = 'NO FINDINGS\nRecommendation: approve because the diff is sound.';

  test('that names no code stays open until that reviewer gives one gstack accepts', () => {
    const b = branch();
    b.review([]);
    const r = collect(b, 'one', 'none', clean);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('UNACCEPTED_ANSWER_OPEN: reader=red-team ids=unaccepted-answer:red-team@');
    const [id] = openIds(b);
    expect(id).toStartWith('unaccepted-answer:red-team@');
    expect(b.ship().err).toContain(id!);
    expect(collect(b, 'two', 'current', clean).status).toBe(0);
    expect(openIds(b)).toEqual([]);
  }, 180_000);

  test('keeps each blocking finding it holds open, whatever that reviewer says next', () => {
    const b = branch();
    b.review([]);
    const found = JSON.stringify({ severity: 'CRITICAL', path: 'src/app.ts', line: 3, category: 'privacy', summary: 'the last row leaks' });
    expect(collect(b, 'one', `${'0'.repeat(40)} /elsewhere`, found).status).not.toBe(0);
    expect(openIds(b)).toEqual([PRIVACY]);
    expect(collect(b, 'two', 'current', clean).status).toBe(0);
    expect(openIds(b)).toEqual([PRIVACY]);
  }, 180_000);
});

onPosix("a person's ruling", () => {
  const rule = (b: Branch, by: string, ...more: string[]) => b.bin('gstack-approvals', 'rule', '--finding', PRIVACY, '--head', b.head(), '--reason', 'the label is already public', '--by', by, ...more);
  const owned = () => {
    const b = branch();
    b.git('checkout', '-q', 'main');
    b.put('.gstack/ship-policy.json', `${JSON.stringify({ bump: 'patch', queue_mode: 'stamp-at-merge', changelog: 'CHANGELOG.md', history: 'squash-ok', maintainers: ['octo-owner'] })}\n`);
    b.git('commit', '-qam', 'owner'); b.git('push', '-q', 'origin', 'main'); b.git('checkout', '-q', 'feat'); b.git('merge', '-q', '--no-edit', 'main');
    b.review([critical]);
    return b;
  };

  test("accepts a finding's risk only from a listed maintainer, in their own words", () => {
    const b = owned();
    expect(rule(b, 'Someone Else', '--words', 'ship it').err).toContain('only octo-owner accepts a finding\'s risk');
    expect(rule(b, 'octo-owner').err).toContain('--words');
    expect(openIds(b)).toEqual([PRIVACY]);
    const r = rule(b, 'Octo Owner (octo-owner)', '--words', 'I accept that, ship it');
    expect(r.status, r.err).toBe(0);
    expect(openIds(b)).toEqual([]);
  }, 180_000);

  test('that the harm can be undone needs someone who read the finding in full', () => {
    const b = owned();
    expect(rule(b, 'Someone Else', '--can-be-undone').err).toContain('--read-in-full');
    expect(openIds(b)).toEqual([PRIVACY]);
    const r = rule(b, 'Someone Else', '--can-be-undone', '--read-in-full', '--words', 'a label we can change back');
    expect(r.status, r.err).toBe(0);
    expect(openIds(b)).toEqual([]);
    expect(b.ok('gstack-approvals', 'rulings').out).toContain('can be undone, read in full');
  }, 180_000);
});
