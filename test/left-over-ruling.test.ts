/**
 * A fix may ship with a serious problem it leaves behind when gstack ran a test on the base branch and on the exact commit and the problem
 * is no worse (docs/review-policy.md#left-over-no-worse). The finding stays listed with its owner and date, and each missing or false part refuses.
 *
 * Every case drives the real commands in a throwaway repository. No model runs.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readBranchRoundSummary, unprovenFindingsAt, unprovenFindingsReason } from '../lib/branch-review-rounds';
import { lapsedLeftOver, leftOver, leftOverLines, publicRuledNote, stillRules } from '../lib/ruled-notes';
import { bindShippedReceipt } from '../lib/ship-receipt-depth';
import { branch, CORRECTNESS, expectRefused, PRIVACY, raised, removeBranches, type Branch } from './helpers/finding-closure-fixture';

removeBranches({ GSTACK_SESSION_KIND: 'unattended' });
const onPosix = process.platform === 'win32' ? describe.skip : describe;
const TEST = 'test/drops.test.ts', NOTE = 'Totals can still leave out the last two rows.';
const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
const drops = (n: number) => `export const dropped = ${n};\n`;
const atMost = (n: number, name = 'at most two rows are dropped') => `import { expect, test } from 'bun:test';\nimport { dropped } from '../src/drops';\ntest('${name}', () => { expect(dropped).toBeLessThanOrEqual(${n}); });\n`;
const openIds = (b: Branch): string[] => unprovenFindingsAt(b.work, b.env, readBranchRoundSummary(b.work, b.env, { base: 'main' })!, { head: b.head(), base: 'main' }).map(f => f.finding);

/** The base branch drops two rows; the branch fixes something else, a review raises the dropped rows, and the test and the release note follow. */
function leftBehind(o: { here?: number; limit?: number; note?: string; finding?: string } = {}): Branch {
  const b = branch(), id = o.finding ?? CORRECTNESS;
  b.git('checkout', '-q', 'main');
  b.put('src/drops.ts', drops(2)); b.git('add', '-A'); b.git('commit', '-qm', 'drops'); b.git('push', '-q', 'origin', 'main');
  b.git('checkout', '-q', 'feat'); b.git('merge', '-q', '--no-edit', 'main');
  b.review([raised(id, 'CRITICAL')]);
  b.put('src/drops.ts', drops(o.here ?? 2)); b.put(TEST, atMost(o.limit ?? 2)); b.put('changelog.d/totals.md', `### Fixed\n- Totals load again. ${o.note ?? NOTE}\n`);
  b.git('add', '-A'); b.git('commit', '-qm', 'fix');
  return b;
}
type Flags = Record<string, string | true | undefined>;
function rule(b: Branch, o: Flags = {}) {
  const flags: Flags = {
    '--left-over': true, '--finding': CORRECTNESS, '--head': b.head(), '--reason': 'the last two rows are still dropped', '--words': 'I read the run', '--by': 'Riley Reader',
    '--owner': 'Olly Owner', '--due': day(3), '--test': TEST, '--release-note': NOTE, '--no-new-exposure': true, '--no-private-leak': true, ...o,
  };
  return b.bin('gstack-approvals', 'rule', ...Object.entries(flags).flatMap(([k, v]) => (v === undefined ? [] : v === true ? [k] : [k, v])));
}
const rulings = (b: Branch) => b.bin('gstack-approvals', 'rulings').out;
/** What the check before a push or a merge says about the findings still open. */
const beforePush = (b: Branch): string => {
  const code = `import { checkReviewSummary } from ${JSON.stringify(path.resolve(import.meta.dir, '../lib/review-eligibility.ts'))}; console.log(checkReviewSummary(process.cwd(), ['--base', 'main', '--since', '2020-01-01T00:00:00Z', '--no-ledger']) ?? 'clear');`;
  const r = Bun.spawnSync([process.execPath, '-e', code], { cwd: b.work, env: b.env, timeout: 120_000 });
  return `${r.stdout}${r.stderr}`.trim();
};
const shipWith = (b: Branch) => b.ship({ body: `\n${rulings(b)}`, refused: true });
/** Change what the approval record says, as time passing or a hand edit would. */
function rewrite(b: Branch, from: string | RegExp, to: string): void {
  const file = b.bin('gstack-approvals', 'path').out.match(/^RECORD: (.+)$/m)![1]!, was = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, was.replace(from, to));
  expect(fs.readFileSync(file, 'utf8')).not.toBe(was);
}

onPosix('a problem a fix leaves behind', () => {
  test('ships when it is no worse, stays listed as open with its owner and date, and blocks again when the day passes', () => {
    const b = leftBehind(), main = b.git('rev-parse', 'origin/main');
    expectRefused(b, CORRECTNESS);
    const r = rule(b);
    expect(r.status, r.err).toBe(0);
    expect(openIds(b)).toEqual([]);
    expect(rulings(b)).toContain(`left over, no worse. Main: ${main}. Here: ${b.head()}. Read by: Riley Reader. Owner: Olly Owner, ${day(3)}. Proof: ${TEST} passes on both (1 case). Riley Reader says no new feature here exposes more people to it and nothing private is leaking now. the last two rows are still dropped`);
    const listed = `LEFT_OVER: ${CORRECTNESS} is still open, and no worse than on ${main.slice(0, 12)}; owner="Olly Owner" due=${day(3)}`;
    expect(b.bin('gstack-review-plan', '--base', 'main', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--adversarial-ran').out).toContain(listed);
    b.newRun();
    b.review([]);
    const shipped = shipWith(b);
    expect(shipped.written, shipped.err).toBe(true);
    const body = path.join(b.root, 'body.md'), text = fs.readFileSync(body, 'utf8');
    expect(text).not.toContain('"closed_by_test"');

    const elsewhere = { ...b.env, GSTACK_HOME: path.join(b.root, 'other'), GSTACK_STATE_ROOT: path.join(b.root, 'other'), GSTACK_STATE_DIR: path.join(b.root, 'other') };
    fs.mkdirSync(elsewhere.GSTACK_STATE_ROOT);
    const verify = () => { const v = Bun.spawnSync([path.resolve(import.meta.dir, '../bin/gstack-ship-receipt'), 'verify', '--body', body], { cwd: b.work, env: elsewhere, timeout: 120_000 }); return `${v.stdout}${v.stderr}`; };
    const land = (t: string) => bindShippedReceipt(b.work, 'origin/main', t, undefined, [b.head()], false, true);
    expect(verify()).toContain(listed);
    const landed = land(text);
    expect(landed.ok ? landed.depthLine : landed.message).toContain(listed);

    const late = `${CORRECTNESS} was left over for Olly Owner to fix by ${day(-1)}, and that day has passed`, past = text.replaceAll(day(3), day(-1));
    const refused = land(past);
    expect([refused.ok, refused.ok ? '' : refused.message]).toEqual([false, expect.stringContaining(late)]);
    fs.writeFileSync(body, past);
    expect(verify()).toContain(late);
    rewrite(b, `Owner: Olly Owner, ${day(3)}`, `Owner: Olly Owner, ${day(-1)}`);
    expect(openIds(b)).toEqual([CORRECTNESS]);
    const again = b.ship({ refused: true });
    expect([again.written, again.err.includes(late)], again.err).toEqual([false, true]);
    expect(rule(b, { '--due': day(5) }).status).toBe(0);
    expect(openIds(b)).toEqual([]);
  }, 300_000);

  test('is open again after any later commit', () => {
    const b = leftBehind();
    expect(rule(b).status).toBe(0);
    expect(beforePush(b)).toBe('clear');
    b.commit('src/other.ts', 'export const other = 3;\n');
    expect(openIds(b)).toEqual([CORRECTNESS]);
    expect(beforePush(b)).toContain('was left over for Olly Owner');
    expect(rulings(b)).not.toContain('left over');
    const s = readBranchRoundSummary(b.work, b.env, { base: 'main' })!;
    expect(unprovenFindingsReason(unprovenFindingsAt(b.work, b.env, s, { head: b.head(), base: 'main' }), b.head())).toContain(`${CORRECTNESS} was left over for Olly Owner to fix by ${day(3)}, which covered only ${b.git('rev-parse', '--short=12', 'HEAD~1')}`);
    expect(rule(b, { '--head': b.git('rev-parse', 'HEAD~1') }).err).toContain('--head must be HEAD');
  }, 240_000);

  test('is refused while any part of the ruling is missing or false', () => {
    const b = leftBehind();
    const refusals: Array<[string, Flags, string]> = [
      ['no comparison', { '--test': undefined }, '--left-over needs --test'],
      ['a comparison only claimed in words', { '--left-over': undefined, '--owner': undefined, '--due': undefined, '--test': undefined, '--release-note': undefined, '--no-new-exposure': undefined, '--no-private-leak': undefined, '--reason': 'left over, no worse' }, 'only with --left-over'],
      ['a test that is not committed', { '--test': 'test/none.test.ts' }, 'is not committed'],
      ['the author read it alone', { '--by': b.git('log', '-1', '--format=%an') }, 'wrote a commit of this change'],
      ['the author under another name', { '--by': `Someone (${b.git('log', '-1', '--format=%ae')})` }, 'wrote a commit of this change'],
      ['the owner of the fix read it alone', { '--by': 'olly owner' }, 'owns the fix'],
      ['nobody owns the fix', { '--owner': undefined }, '--left-over needs --owner'],
      ['no date', { '--due': undefined }, '--left-over needs --due'],
      ['a day that does not exist', { '--due': '2027-02-31' }, '--left-over needs --due'],
      ['a day that has passed', { '--due': day(-1) }, 'has passed'],
      ['a new feature may expose more people', { '--no-new-exposure': undefined }, '--left-over needs --no-new-exposure'],
      ['private information may be leaking now', { '--no-private-leak': undefined }, '--left-over needs --no-private-leak'],
      ['the release notes do not name it', { '--release-note': 'Totals can be wrong.' }, 'no release notes this change adds'],
      ['no release note is given', { '--release-note': undefined }, '--left-over needs --release-note'],
      ['a finding nobody raised', { '--finding': 'src/kept.ts:1:correctness' }, 'is not an open finding'],
      ['its flags without --left-over', { '--left-over': undefined }, 'goes with --left-over'],
    ];
    for (const [name, flags, said] of refusals) {
      const r = rule(b, flags);
      expect([name, r.status !== 0, r.err.includes(said)], `${name}: ${r.err}`).toEqual([name, true, true]);
    }
    expect(openIds(b)).toEqual([CORRECTNESS]);
    expect(rulings(b)).toBe('RULED_NOTES: none\n');
  }, 300_000);

  test('is refused when it got worse, when nothing could be compared, and when it is about private information', () => {
    const worse = rule(leftBehind({ here: 3 }));
    expect([worse.status !== 0, worse.err.includes(`the problem got worse: "at most two rows are dropped" passes on `)], worse.err).toEqual([true, true]);
    const tight = rule(leftBehind({ here: 0, limit: 0 }));
    expect([tight.status !== 0, tight.err.includes('so nothing was compared')], tight.err).toEqual([true, true]);
    const leak = rule(leftBehind({ finding: PRIVACY }), { '--finding': PRIVACY });
    expect([leak.status !== 0, leak.err.includes('is about private information')], leak.err).toEqual([true, true]);
  }, 300_000);
});

test('only a whole left-over reason counts, for its own commit and through its day', () => {
  const [main, here, later] = ['a', 'b', 'c'].map(c => c.repeat(40)) as [string, string, string];
  const reason = (o: Record<string, string> = {}) => { const v = { main, here, due: '2027-01-05', says: ' Riley says no new feature here exposes more people to it and nothing private is leaking now.', ...o }; return `left over, no worse. Main: ${v.main}. Here: ${v.here}. Read by: Riley. Owner: Olly (olly), ${v.due}. Proof: a.test.ts passes on both (2 cases).${v.says} It drops a row`; };
  const note = (r: string, finding = 'a.ts:1:correctness') => ({ finding, head: here, by: 'Riley', reason: r, at: '2027-01-01T00:00:00Z', approval: 'x' });
  expect(leftOver(reason())).toEqual({ main, here, reader: 'Riley', owner: 'Olly (olly)', due: '2027-01-05' });
  expect(stillRules(note(reason()), here, '2027-01-05')).toBe(true);
  expect(stillRules(note(reason()), here, '2027-01-06')).toBe(false);
  expect(stillRules(note(reason()), later, '2027-01-05')).toBe(false);
  for (const bad of [reason({ says: '' }), reason({ here: later }), reason({ main: here }), reason({ main: 'abc' }), reason({ due: 'soon' }), 'Left over, same as before']) expect(stillRules(note(bad), here, '2027-01-05'), bad).toBe(false);
  expect(stillRules(note('the label is already public'), later, '2027-01-06')).toBe(true);
  expect(lapsedLeftOver([note(reason())], here, undefined, '2027-01-06')).toContain('Olly (olly) to fix by 2027-01-05, and that day has passed');

  const secret = publicRuledNote(note(reason({ due: '2999-01-05' }), 'a.ts:1:security'));
  expect(JSON.stringify(secret)).not.toMatch(/a\.ts|a\.test|drops a row/);
  expect(leftOverLines([secret], here)).toEqual([expect.stringContaining('owner="Olly (olly)" due=2999-01-05')]);
});
