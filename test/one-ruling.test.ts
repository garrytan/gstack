/**
 * One ruling settles a finding everywhere: under each id it is open by, for the plan, the receipt and the landing checks
 * (docs/review-policy.md#one-ruling). A different finding stays open, and every refusal names all that is left.
 *
 * Each case drives the real commands in a throwaway repository. No model runs.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { unresolvedCapStopAt } from '../lib/branch-review-rounds';
import { openFindings } from '../lib/finding-proof-log';
import { idsToRule } from '../lib/ruling-ids';
import { branch, CORRECTNESS, PRIVACY, raised, removeBranches, type Branch } from './helpers/finding-closure-fixture';

removeBranches({ GSTACK_SESSION_KIND: 'unattended' });
const onPosix = process.platform === 'win32' ? describe.skip : describe;
const OTHER = 'src/app.ts:6:correctness', SAME_LINE = 'src/app.ts:3:data-loss';
const openIds = (b: Branch) => openFindings(b.work, b.env).map(f => f.finding);
const refusal = (b: Branch) => { const s = unresolvedCapStopAt(b.work, b.env, { head: b.head(), base: 'main' }); return s.blocked ? s.reason : ''; };
const rule = (b: Branch, ...findings: string[]) => {
  const r = b.bin('gstack-approvals', 'rule', ...findings.flatMap(f => ['--finding', f]), '--head', b.head(), '--reason', 'the owner accepts it', '--words', 'ship it', '--by', 'Pat Owner');
  expect(r.status, r.err).toBe(0);
  return r.err;
};
/** The plan, the receipt and its check all pass with no further ruling. */
function ships(b: Branch): void {
  expect([openIds(b), refusal(b), b.plan().next.step]).toEqual([[], '', 'done']);
  const r = b.ship({ body: `\n${b.bin('gstack-approvals', 'rulings').out}` });
  expect(r.written, r.err).toBe(true);
  expect(b.bin('gstack-ship-receipt', 'verify', '--body', path.join(b.root, 'body.md')).status).toBe(0);
}

onPosix('one ruling', () => {
  for (const id of [CORRECTNESS, PRIVACY]) {
    test(`on either line number settles a ${id.split(':')[2]} finding whose line moved between two reviews`, () => {
      const moved = id.replace(':3:', ':5:');
      for (const given of [id, moved]) {
        const b = branch();
        b.review([raised(id, 'CRITICAL')]);
        b.commit('src/app.ts', `// one\n// two\n${b.app('broken')}`);
        b.newRun();
        b.review([raised(moved, 'CRITICAL')], { pass: 2 });
        expect(openIds(b)).toEqual([id, moved]);
        for (const x of [id, moved]) expect(refusal(b)).toContain(x);
        expect(rule(b, given)).toBe('');
        ships(b);
      }
    }, 300_000);
  }

  test('covers two ids that may be two problems only when it names both, and leaves another finding in the file open', () => {
    const b = branch();
    b.review([{ ...raised(CORRECTNESS, 'CRITICAL'), ledger_id: 'p1/red-team#1' }, { ...raised(SAME_LINE, 'CRITICAL'), ledger_id: 'p1/outside-voice#1' }, raised(OTHER, 'CRITICAL')]);
    expect(rule(b, 'src/app.ts:4:correctness')).toBe(`RULING_NOT_MATCHED: no open finding here has the id you gave (src/app.ts:4:correctness), so this ruling closes nothing yet\nSTILL_OPEN: ${[CORRECTNESS, SAME_LINE, OTHER].join(', ')}\n`);
    expect(rule(b, 'p1/red-team#1', SAME_LINE)).toBe(`STILL_OPEN: ${OTHER}\n`);
    expect(openIds(b)).toEqual([OTHER]);
    expect(b.ship({ refused: true, body: `\n${b.bin('gstack-approvals', 'rulings').out}` }).written).toBe(false);
    expect(rule(b, OTHER)).toBe('');
    ships(b);
    b.git('checkout', '-q', 'main');
    expect(b.bin('gstack-approvals', 'rule', '--branch', 'feat', '--finding', 'src/app.ts:4:correctness', '--head', b.head(), '--reason', 'accepted', '--words', 'ship it', '--by', 'Pat Owner').err).toBe('');
  }, 240_000);

  test('settles a finding only a saved answer holds, and an answer nobody can read', () => {
    const b = branch();
    b.review([]);
    const saved = (role: string, blocking: unknown[]) => fs.appendFileSync(b.log(), `${JSON.stringify({ skill: 'unaccepted-answer', role, reader: role, output: '/gone.txt', output_sha256: role.padEnd(64, 'a'), why: 'it names no commit', blocking, timestamp: new Date().toISOString(), logged_branch_id: createHash('sha256').update('feat').digest('hex') })}\n`);
    saved('red-team', [{ severity: 'CRITICAL', raw: JSON.stringify({ path: 'src/app.ts', line: 6, category: 'correctness', summary: 'drops a row' }) }]);
    saved('outside-voice', []);
    const [, unread] = openIds(b);
    expect(openIds(b)).toEqual([OTHER, expect.stringMatching(/^unaccepted-answer:outside-voice@/)]);
    expect(rule(b, OTHER, unread!)).toBe('');
    ships(b);
  }, 240_000);

  test('is asked for once: a refusal for a hold names every open finding too', () => {
    const b = branch();
    b.review([raised(CORRECTNESS, 'CRITICAL'), raised(OTHER, 'CRITICAL')]);
    b.ok('gstack-approvals', 'add', '--ask', 'ship this branch', '--words', 'not yet', '--by', 'Pat Owner', '--scope', 'ship_hold feat', '--outcome', 'rejected');
    expect(refusal(b)).toContain('hold active');
    expect(refusal(b)).toContain(`also open here: ${CORRECTNESS}, ${OTHER}`);
  }, 120_000);
});

test('a ruling never spreads to another finding, and a private one gives no reason under its other ids', () => {
  const f = (finding: string, o: object = {}) => ({ finding, severity: 'CRITICAL', summary: '', commit: 'c', ...o });
  const ids = (open: ReturnType<typeof f>[], ...given: string[]) => { const r = idsToRule(open, given); return [Object.fromEntries([...r.record].map(([k, v]) => [k, v.hideReason])), r.unmatched]; };
  const [was, now] = ['src/app.ts:3:security', 'src/app.ts:5:security'] as const;
  const same = [f(was, { also: [now, 'finding-aaaaaaaaaaaa'] }), f(now), f(SAME_LINE), f(OTHER, { reader_id: 'p1/red-team#1' })];
  expect(ids(same, now)).toEqual([{ [was]: false, [now]: false, 'finding-aaaaaaaaaaaa': true }, []]);
  expect(ids(same, 'p1/red-team#1')).toEqual([{ [OTHER]: false }, []]);
  expect(ids([...same, f(CORRECTNESS, { reader_id: 'p1/red-team#1' })], 'p1/red-team#1')).toEqual([{ 'p1/red-team#1': false }, ['p1/red-team#1']]);
  expect(ids([f(CORRECTNESS, { gate: true })], CORRECTNESS)).toEqual([{ [CORRECTNESS]: false }, [CORRECTNESS]]);
});
