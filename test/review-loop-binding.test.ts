/**
 * GST-1168: the receipt's review counts bind by finding id. Each case is a shape a real /ship run produced
 * (GBEV-3 gbrain-evals#310, GEVA-223 gstack-evals#174, #3906 at 9417c7d, #3892/#3903/#3911); before the fix
 * the summary paired rows and ledgers by path:line only and dropped rows it could not place without a word.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bindReview } from '../lib/review-evidence';
import { bareLedgerIdMatchesPassDir, isMalformedPassDir, PASS_DIR_RE, parsePassDir, parsePassQualifiedLedgerId, rowFindingMatchesOpenId } from '../lib/review-ledger-id';
import { evaluateReviewRun, receiptReviewProblem } from '../lib/review-eligibility';
import { evaluateRunStages } from '../lib/review-stages';
import { parseFixTrailers, reviewLoopLine, summarizeReviewLoop, type LedgerPass } from '../lib/review-scope';
import { appendEvent, collect, recordJudgment, type LedgerBlocker } from '../lib/review-ledger';
import { unruledOpenBlockers } from '../lib/ship-receipt';

const SINCE = '2026-11-02T10:00:00.000Z';
const at = (min: number) => new Date(Date.parse(SINCE) + min * 60_000).toISOString();
const row = (skill: string, min: number, findings: Record<string, unknown>[], extra: Record<string, unknown> = {}) =>
  ({ skill, via: 'ship', review_scope: 'frozen', review_binding: { started_at: at(min) }, findings, ...extra });
const blocker = (pass: string, id: string, locus: string | null): LedgerBlocker => ({ id, locus, key: `${pass}/${id}` });
const pass = (min: number, ids: string[], fixCheck = false): LedgerPass => ({ started: Date.parse(at(min)), fixCheck, ids });

describe('review loop counts bind by finding id (GST-1168)', () => {
  test('GBEV-3: a deferred finding logged late counts once and a fix-check never marks it fixed', () => {
    const rows = [
      row('review', 1, [{ fingerprint: 'src/a.ts:10:correctness', severity: 'CRITICAL', action: 'fixed', blocking: true, raised_by: 'adversarial-native', ledger_id: 'p1/adversarial-native#1' }]),
      row('review-late-defer', 30, [{ fingerprint: 'src/b.ts:20:security', severity: 'CRITICAL', action: 'deferred', issue: 311, blocking: true, raised_by: 'adversarial-native', ledger_id: 'p1/adversarial-native#2' }]),
    ];
    const ledgers = [[blocker('p1', 'adversarial-native#1', 'src/a.ts:10'), blocker('p1', 'adversarial-native#2', 'src/b.ts:21')], []];
    const s = summarizeReviewLoop(rows, SINCE, ledgers, [pass(0, ['p1/adversarial-native#1', 'p1/adversarial-native#2']), pass(20, ['fc/fix-check#1'], true)]);
    expect({ found: s.blocking_found, fixed: s.fixed, deferred: s.deferred, unrecorded: s.unrecorded }).toEqual({ found: 2, fixed: 1, deferred: 1, unrecorded: undefined });
  });

  test('GEVA-223: native findings with no path:line pair with their rows by ledger_id', () => {
    const ids = Array.from({ length: 9 }, (_, i) => `adversarial-native#${i + 1}`);
    const findings = [
      ...ids.map((id, i) => ({ fingerprint: `lib/x.ts:${10 * (i + 1)}:correctness`, severity: 'CRITICAL', action: 'fixed', blocking: true, raised_by: 'adversarial-native', ledger_id: `p1/${id}` })),
      ...Array.from({ length: 6 }, (_, i) => ({ fingerprint: `lib/y.ts:${i + 1}:style`, severity: 'INFORMATIONAL', action: 'noted', blocking: false, raised_by: 'specialist' })),
    ];
    const s = summarizeReviewLoop([row('review', 1, findings)], SINCE, [ids.map(id => blocker('p1', id, null))], [pass(0, ids.map(id => `p1/${id}`))]);
    expect({ found: s.blocking_found, fixed: s.fixed, noted: s.noted, unrecorded: s.unrecorded }).toEqual({ found: 9, fixed: 9, noted: 6, unrecorded: undefined });
  });

  test('#3906: fixes named by Review-Finding trailers count even when no row recorded the findings', () => {
    const ledger = [1, 2, 3].map(n => blocker('p1', `red-team#${n}`, `lib/auth.ts:${25 + 15 * n}`));
    const trailers = parseFixTrailers('9417c7d0000000000000000000000000000000000', ['p1/red-team#1 reader=red-team', 'p1/red-team#2 reader=red-team', 'p1/red-team#3 reader=red-team']);
    const s = summarizeReviewLoop([row('review', 1, [])], SINCE, [ledger], [pass(0, ledger.map(b => b.key!))], trailers);
    expect({ found: s.blocking_found, fixed: s.fixed, unrecorded: s.unrecorded }).toEqual({ found: 3, fixed: 3, unrecorded: undefined });
    expect(reviewLoopLine(s)).toContain('fixed=3');
  });

  test('#3892/#3903/#3911: a row with no start token and no readable time is named unbound, never dropped silently', () => {
    const tokenless = { skill: 'review', via: 'ship', pass: 2, timestamp: 'TIMESTAMP', findings: [{ fingerprint: 'lib/q.ts:7:correctness', severity: 'CRITICAL', action: 'fixed', blocking: true }] };
    const s = summarizeReviewLoop([row('review', 1, []), tokenless], SINCE);
    expect(s.unbound).toEqual(['row review pass=2: no start token and no readable timestamp, so it cannot be placed in this run']);
    expect(reviewLoopLine(s)).toContain('unbound=1');
  });

  test('a ledger_id no ledger collected and a trailer naming nothing are unbound with their names', () => {
    const rows = [row('review', 1, [{ fingerprint: 'lib/z.ts:3:correctness', severity: 'CRITICAL', action: 'fixed', blocking: true, raised_by: 'specialist', ledger_id: 'p9/specialist#4' }])];
    const s = summarizeReviewLoop(rows, SINCE, [[]], [pass(0, [])], parseFixTrailers('abc1234def567', ['p1/targeted#2 reader=targeted', 'no-reader-field']));
    expect(s.unbound).toEqual([
      'ledger_id p9/specialist#4: no dispatch ledger of this run collected it',
      "trailer abc1234def56 Review-Finding: p1/targeted#2 reader=targeted: names no finding this run's rows or ledgers hold",
    ]);
  });

  test('GBEV-3: a voided pass (its ledger never judged, no row names it) is left out by name, and the restarted pass counts alone', () => {
    const rows = [row('review', 30, [{ fingerprint: 'src/a.ts:10:correctness', severity: 'CRITICAL', action: 'fixed', blocking: true, raised_by: 'red-team', ledger_id: 'p2/red-team#1' }], { pass: 2 })];
    const ledgers = [[blocker('p1', 'red-team#1', 'src/a.ts:10'), blocker('p1', 'red-team#2', 'src/c.ts:5')], [blocker('p2', 'red-team#1', 'src/a.ts:10')]];
    const passes = [{ ...pass(0, ['p1/red-team#1', 'p1/red-team#2']), name: 'p1', judged: false }, { ...pass(20, ['p2/red-team#1']), name: 'p2', judged: true }];
    const s = summarizeReviewLoop(rows, SINCE, ledgers, passes);
    expect({ found: s.blocking_found, fixed: s.fixed, unrecorded: s.unrecorded, unbound: s.unbound }).toEqual({ found: 1, fixed: 1, unrecorded: undefined, unbound: undefined });
    expect(s.voided).toEqual(['pass p1: its ledger was never judged and no review-log row names it (an abandoned pass), so its 2 collected findings are left out']);
  });

  test('an unjudged fix-check ledger with no row still counts as a fix-check, never voided', () => {
    const rows = [row('review', 20, [], { pass: 1 })];
    const passes = [{ ...pass(0, ['p1/red-team#1']), name: 'p1', judged: true }, { ...pass(40, ['fc/fix-check#1'], true), name: 'fc', judged: false }];
    const s = summarizeReviewLoop(rows, SINCE, [[], []], passes);
    expect(s.voided).toBeUndefined();
    expect(s.fix_checks).toBe(1);
  });

  test('the last pass is never voided: an unjudged pass no later pass replaced keeps its blockers', () => {
    const ledgers = [[blocker('p1', 'red-team#1', 'src/a.ts:10')]];
    const s = summarizeReviewLoop([], SINCE, ledgers, [{ ...pass(0, ['p1/red-team#1']), name: 'p1', judged: false }]);
    expect(s.voided).toBeUndefined();
    expect(s.blocking_found).toBe(1);
  });

  test('a judged pass with no row is still named unbound, never voided', () => {
    const rows = [row('review', 30, [], { pass: 2 })];
    const s = summarizeReviewLoop(rows, SINCE, [[blocker('p1', 'red-team#1', 'src/a.ts:10')], []], [{ ...pass(0, ['p1/red-team#1']), name: 'p1', judged: true }, { ...pass(20, []), name: 'p2', judged: true }]);
    expect(s.voided).toBeUndefined();
    expect(s.unbound).toEqual(['pass 1 (ledger p1): no review-log row, so its fixes and dispositions cannot be counted']);
  });

  test('#3911 at 4340ed4c: a fix-check row written twice counts once, and pass 1 with no row is named', () => {
    const fc = { skill: 'review-fix-check', via: 'ship', pass: 2, commit: '4340ed4c', review_binding: { started_at: at(40) }, findings: [{ fingerprint: 'lib/p.ts:9:correctness', severity: 'CRITICAL', action: 'fixed', blocking: true, raised_by: 'fix-check', ledger_id: 'fc/fix-check#1' }] };
    const rows = [row('review', 20, [], { pass: 2, commit: '1111111' }), fc, { ...fc }];
    const passes = [{ ...pass(0, []), name: 'p1' }, { ...pass(20, []), name: 'p2' }, { ...pass(40, ['fc/fix-check#1'], true), name: 'fc' }];
    const s = summarizeReviewLoop(rows, SINCE, [[], [], [blocker('fc', 'fix-check#1', 'lib/p.ts:9')]], passes);
    expect({ passes: s.passes, fix_checks: s.fix_checks, found: s.blocking_found, fixed: s.fixed }).toEqual({ passes: 1, fix_checks: 1, found: 1, fixed: 1 });
    expect(s.unbound).toEqual(['pass 1 (ledger p1): no review-log row, so its fixes and dispositions cannot be counted']);
  });

  test('a fingerprint trailer binds a finding that also carries a ledger_id (outside voice #2)', () => {
    const rows = [row('review', 1, [{ fingerprint: 'src/auth.ts:10:correctness', severity: 'CRITICAL', blocking: true, raised_by: 'red-team', ledger_id: 'p1/red-team#1' }])];
    const s = summarizeReviewLoop(rows, SINCE, [[blocker('p1', 'red-team#1', 'src/auth.ts:10')]], [pass(0, ['p1/red-team#1'])], parseFixTrailers('abc', ['src/auth.ts:10:correctness reader=red-team']));
    expect({ fixed: s.fixed, unrecorded: s.unrecorded, unbound: s.unbound }).toEqual({ fixed: 1, unrecorded: undefined, unbound: undefined });
  });

  test('rows without ledger_id keep pairing by path:line, as before', () => {
    const rows = [row('review', 1, [{ fingerprint: 'src/a.ts:10:correctness', severity: 'CRITICAL', action: 'fixed', blocking: true, raised_by: 'specialist' }])];
    const s = summarizeReviewLoop(rows, SINCE, [[blocker('p1', 'specialist/security#1', 'src/a.ts:10')]]);
    expect({ found: s.blocking_found, fixed: s.fixed, unrecorded: s.unrecorded, unbound: s.unbound }).toEqual({ found: 1, fixed: 1, unrecorded: undefined, unbound: undefined });
  });
});

describe('pass-scoped ledger_id validation and legacy collision handling', () => {
  test('bindReview rejects bare and malformed ledger_ids before consuming the start token', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'review-ledger-id-'));
    try {
      const reviewDir = path.join(tmp, 'proj');
      const startsDir = path.join(reviewDir, '.review-starts');
      fs.mkdirSync(startsDir, { recursive: true });
      const token = '11111111-1111-4111-8111-111111111111';
      const wtree = 'a'.repeat(40);
      const tokenFile = path.join(startsDir, `${token}.json`);
      fs.writeFileSync(tokenFile, JSON.stringify({
        skill: 'review', repo: tmp, branch: 'feat', wtree, started_at: SINCE,
      }));
      const env: NodeJS.ProcessEnv = {
        GSTACK_REVIEW_DIR: reviewDir,
        GSTACK_REVIEW_REPO: tmp,
        GSTACK_REVIEW_BRANCH: 'feat',
        GSTACK_STAMP_WTREE: wtree,
        GSTACK_STAMP_COMMIT_FULL: 'b'.repeat(40),
        GSTACK_STAMP_TREE: wtree,
        GSTACK_STAMP_DIRTY: 'false',
        GSTACK_STAMP_SESSION_KIND: 'unattended',
      };
      const badIds: unknown[] = [
        'specialist-batched#1',
        'outside-voice#1',
        'adversarial-native#2',
        'red-team#1',
        'fix-check#1',
        'specialist/security#1',
        'specialist-batched#1/2#1',
        'outside-voice/structured#1',
        'targeted/targeted#1',
        'specialist/cross-cutting#1',
        'specialist/red-team#1',
        'red-team/red-team#1',
        'outside-voice/outside-voice#1',
        'audit/perf#1',
        'src/a.ts:10:correctness',
        '',
        '   ',
        'p1/',
        '/outside-voice#1',
        '../outside-voice#1',
        'p1/../outside-voice#1',
        'p1//outside-voice#1',
        123,
      ];
      for (const bad of badIds) {
        expect(() => bindReview({
          skill: 'review', via: 'ship', pass: 3, completed: true, converged: false, status: 'issues_found',
          findings: [{ fingerprint: 'src/b.ts:20:skipped-transition', severity: 'CRITICAL', blocking: true, action: 'open', ledger_id: bad }],
        }, token, env)).toThrow(/pass-qualified/i);
        expect(fs.existsSync(tokenFile)).toBe(true);
      }

      // The example names a real id shape: the first well-formed bare id given, never a quoted empty string or a number.
      const messageFor = (ids: unknown[]) => {
        try { bindReview({ skill: 'review', via: 'ship', pass: 3, status: 'issues_found', findings: ids.map(ledger_id => ({ fingerprint: 'src/b.ts:20:cat', severity: 'CRITICAL', action: 'open', ledger_id })) }, token, env); } catch (e: any) { return String(e.message); }
        return '';
      };
      expect(messageFor([''])).toContain('e.g. "p3/outside-voice#1"), got ""; ');
      expect(messageFor([''])).toContain('leave ledger_id off a finding no dispatched reader raised');
      expect(messageFor([123, '', 'targeted/targeted#1'])).toContain('e.g. "p3/targeted/targeted#1"), got 123, "", targeted/targeted#1; ');
      expect(fs.existsSync(tokenFile)).toBe(true);

      // Late-defer rows are also validated even though they are not diff reviews.
      expect(() => bindReview({
        skill: 'review-late-defer', via: 'ship', pass: 2, status: 'issues_found',
        findings: [{ fingerprint: 'src/b.ts:20:skipped-transition', severity: 'CRITICAL', blocking: true, action: 'deferred', ledger_id: 'outside-voice#1' }],
      }, '', env)).toThrow(/pass-qualified/i);

      // Valid pass-qualified ledger_ids (plus omitted and null) succeed and consume the token.
      const accepted = bindReview({
        skill: 'review', via: 'ship', pass: 3, review_scope: 'frozen', completed: true, converged: true, status: 'clean',
        findings: [
          { fingerprint: 'src/a.ts:10:cat', severity: 'INFORMATIONAL', blocking: false, action: 'noted', ledger_id: 'p1/specialist-batched#1' },
          { fingerprint: 'src/b.ts:20:cat', severity: 'INFORMATIONAL', blocking: false, action: 'noted', ledger_id: 'p2/specialist/security#1' },
          { fingerprint: 'src/c.ts:30:cat', severity: 'INFORMATIONAL', blocking: false, action: 'noted', ledger_id: 'p3/specialist-batched#1/2#1' },
          { fingerprint: 'src/d.ts:40:cat', severity: 'INFORMATIONAL', blocking: false, action: 'noted', ledger_id: 'p1-voices/outside-voice#1' },
          { fingerprint: 'src/e.ts:50:cat', severity: 'INFORMATIONAL', blocking: false, action: 'noted', ledger_id: 'fc/fix-check#1' },
          { fingerprint: 'src/f.ts:60:cat', severity: 'INFORMATIONAL', blocking: false, action: 'noted', ledger_id: 'fix-check/fix-check#1' },
          { fingerprint: 'src/g.ts:70:cat', severity: 'INFORMATIONAL', blocking: false, action: 'noted', ledger_id: 'p2/red-team-1' },
          { fingerprint: 'src/j.ts:10:cat', severity: 'INFORMATIONAL', blocking: false, action: 'noted', ledger_id: 'p1/targeted/targeted#1' },
          { fingerprint: 'src/k.ts:20:cat', severity: 'INFORMATIONAL', blocking: false, action: 'noted', ledger_id: 'p1/specialist/cross-cutting#1' },
          { fingerprint: 'src/l.ts:30:cat', severity: 'INFORMATIONAL', blocking: false, action: 'noted', ledger_id: 'fix-check/targeted/targeted#1' },
          { fingerprint: 'src/h.ts:80:cat', severity: 'INFORMATIONAL', blocking: false, action: 'noted', ledger_id: null },
          { fingerprint: 'src/i.ts:90:cat', severity: 'INFORMATIONAL', blocking: false, action: 'noted' },
        ],
      }, token, env);
      expect(accepted.review_binding.state).toBe('verified');
      expect(fs.existsSync(tokenFile)).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('legacy multi-pass bare-ID collision keeps Pass 3 fingerprint, binds unambiguous passes, and never revives Pass 1', () => {
    const rows = [
      row('review', 1, [
        { fingerprint: 'src/a.ts:10:interaction-states', severity: 'CRITICAL', action: 'auto-fixed', blocking: true, raised_by: 'specialist', ledger_id: 'specialist-batched#1' },
        { fingerprint: 'src/x.ts:146:outside-voice', severity: 'CRITICAL', action: 'fixed', blocking: true, raised_by: 'outside-voice', ledger_id: 'outside-voice#1' },
      ], { pass: 1, commit: '1111111' }),
      row('review', 20, [], { pass: 2, commit: '2222222' }),
      row('review', 40, [
        { fingerprint: 'src/b.ts:20:skipped-transition', severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'specialist', ledger_id: 'specialist-batched#1' },
        { fingerprint: 'src/y.ts:49:outside-voice', severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'outside-voice', ledger_id: 'outside-voice#1' },
      ], { pass: 3, commit: '3333333' }),
    ];
    const ledgers = [
      [blocker('p1', 'specialist-batched#1', 'src/a.ts:10'), blocker('p1', 'outside-voice#1', 'src/x.ts:146')],
      [],
      [blocker('p3', 'specialist-batched#1', 'src/b.ts:20'), blocker('p3', 'outside-voice#1', 'src/y.ts:49')],
    ];
    const passes: LedgerPass[] = [
      { ...pass(0, ['p1/specialist-batched#1', 'p1/outside-voice#1']), name: 'p1', judged: true },
      { ...pass(19, []), name: 'p2', judged: true },
      { ...pass(39, ['p3/specialist-batched#1', 'p3/outside-voice#1']), name: 'p3', judged: true },
    ];
    const s = summarizeReviewLoop(rows, SINCE, ledgers, passes);
    expect({
      passes: s.passes,
      blocking_found: s.blocking_found,
      fixed: s.fixed,
      deferred: s.deferred,
      noted: s.noted,
      unrecorded: s.unrecorded,
      unbound: s.unbound,
    }).toEqual({
      passes: 3,
      blocking_found: 4,
      fixed: 2,
      deferred: 0,
      noted: 0,
      unrecorded: undefined,
      unbound: undefined,
    });
    expect(s.open).toEqual([
      { id: 'p3/specialist-batched#1', fingerprint: 'src/b.ts:20:skipped-transition' },
      { id: 'p3/outside-voice#1', fingerprint: 'src/y.ts:49:outside-voice' },
    ]);

    // Under --no-ledger, bare ledger_ids cannot bind to ledgers: keep pass-specific fingerprints and surface unbound.
    const noLedger = summarizeReviewLoop(rows, SINCE);
    expect(noLedger.blocking_found).toBe(4);
    expect(noLedger.fixed).toBe(2);
    expect(noLedger.open).toEqual(['src/b.ts:20:skipped-transition', 'src/y.ts:49:outside-voice']);
    expect(noLedger.unbound?.length).toBe(4);
  });

  test('legacy bare-ID in a later pass never cross-clears an earlier pass open finding', () => {
    const rows = [
      row('review', 1, [
        { fingerprint: 'src/a.ts:10:security', severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'outside-voice', ledger_id: 'outside-voice#1' },
      ], { pass: 1, commit: '1111111' }),
      row('review', 20, [
        { fingerprint: 'src/b.ts:20:perf', severity: 'CRITICAL', action: 'fixed', blocking: true, raised_by: 'outside-voice', ledger_id: 'outside-voice#1' },
      ], { pass: 2, commit: '2222222' }),
    ];
    const s = summarizeReviewLoop(rows, SINCE);
    expect(s.blocking_found).toBe(2);
    expect(s.fixed).toBe(1);
    expect(s.open).toEqual(['src/a.ts:10:security']);
    expect(s.unbound?.length).toBe(2);
  });

  test('legacy bare-ID ambiguity fails closed on missing pass, locus conflict, multi-pass missing locus, and ambiguous bare trailers', () => {
    // 1. Missing pass on adversarial-review row while multiple passes hold outside-voice#1.
    const missingPassRows = [
      row('review', 1, [{ fingerprint: 'src/x.ts:146:outside-voice', severity: 'CRITICAL', action: 'fixed', blocking: true, raised_by: 'outside-voice', ledger_id: 'outside-voice#1' }], { pass: 1 }),
      row('adversarial-review', 30, [{ fingerprint: 'src/y.ts:49:outside-voice', severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'outside-voice', ledger_id: 'outside-voice#1' }]),
    ];
    const ledgers = [
      [blocker('p1', 'outside-voice#1', 'src/x.ts:146')],
      [blocker('p2', 'outside-voice#1', 'src/y.ts:49')],
    ];
    const passes: LedgerPass[] = [
      { ...pass(0, ['p1/outside-voice#1']), name: 'p1', judged: true },
      { ...pass(25, ['p2/outside-voice#1']), name: 'p2', judged: true },
    ];
    const sMissing = summarizeReviewLoop(missingPassRows, SINCE, ledgers, passes);
    expect(sMissing.open).toEqual(['src/y.ts:49:outside-voice']);
    expect(sMissing.unrecorded).toBe(1);
    expect(sMissing.unbound?.some(u => u.includes('outside-voice#1') && u.includes('missing pass'))).toBe(true);

    // 2. Conflicting locus on exact pass fails closed and never pairs the ledger blocker.
    const conflictRows = [
      row('review', 1, [{ fingerprint: 'src/b.ts:20:skipped-transition', severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'specialist', ledger_id: 'specialist-batched#1' }], { pass: 1 }),
    ];
    const sConflict = summarizeReviewLoop(
      conflictRows,
      SINCE,
      [[blocker('p1', 'specialist-batched#1', 'src/other.ts:99')]],
      [{ ...pass(0, ['p1/specialist-batched#1']), name: 'p1', judged: true }],
    );
    expect(sConflict.open).toEqual(['src/b.ts:20:skipped-transition']);
    expect(sConflict.unrecorded).toBe(1);
    expect(sConflict.unbound?.some(u => u.includes('conflicts with p1/specialist-batched#1 locus'))).toBe(true);

    // 3. Multiple passes holding a bare id whose ledger blocker has locus: null cannot be verified -> fails closed.
    const noLocusRows = [
      row('review', 1, [{ fingerprint: 'src/a.ts:10:bug', severity: 'CRITICAL', action: 'fixed', blocking: true, raised_by: 'adversarial-native', ledger_id: 'adversarial-native#1' }], { pass: 1 }),
      row('review', 20, [{ fingerprint: 'src/b.ts:20:bug', severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'adversarial-native', ledger_id: 'adversarial-native#1' }], { pass: 2 }),
    ];
    const sNoLocus = summarizeReviewLoop(
      noLocusRows,
      SINCE,
      [[blocker('p1', 'adversarial-native#1', null)], [blocker('p2', 'adversarial-native#1', null)]],
      [{ ...pass(0, ['p1/adversarial-native#1']), name: 'p1', judged: true }, { ...pass(19, ['p2/adversarial-native#1']), name: 'p2', judged: true }],
    );
    expect(sNoLocus.open).toEqual(['src/b.ts:20:bug']);
    expect(sNoLocus.unrecorded).toBe(2);
    expect(sNoLocus.unbound?.length).toBe(2);

    // 4. Ambiguous bare Review-Finding trailer across multiple passes fails closed.
    const sTrailer = summarizeReviewLoop(
      [row('review', 1, [], { pass: 1 }), row('review', 20, [], { pass: 2 })],
      SINCE,
      [[blocker('p1', 'red-team#1', 'src/a.ts:10')], [blocker('p2', 'red-team#1', 'src/b.ts:20')]],
      [{ ...pass(0, ['p1/red-team#1']), name: 'p1', judged: true }, { ...pass(19, ['p2/red-team#1']), name: 'p2', judged: true }],
      parseFixTrailers('deadbeef1234567890', ['red-team#1 reader=red-team']),
    );
    expect(sTrailer.fixed).toBe(0);
    expect(sTrailer.unrecorded).toBe(2);
    expect(sTrailer.unbound?.some(u => u.includes('red-team#1') && u.includes('matches multiple findings'))).toBe(true);
  });

  test('clean pass-prefixed multi-pass logs (p1/p2/p3) report exact counts with unbound=0', () => {
    const rows = [
      row('review', 1, [
        { fingerprint: 'src/a.ts:10:interaction-states', severity: 'CRITICAL', action: 'auto-fixed', blocking: true, raised_by: 'specialist', ledger_id: 'p1/specialist-batched#1' },
      ], { pass: 1, commit: '1111111' }),
      row('review', 20, [
        { fingerprint: 'src/c.ts:30:outside', severity: 'CRITICAL', action: 'deferred', blocking: true, raised_by: 'outside-voice', ledger_id: 'p2/outside-voice#1' },
        { fingerprint: 'src/d.ts:40:style', severity: 'INFORMATIONAL', action: 'noted', blocking: false, raised_by: 'specialist', ledger_id: 'p2/specialist-batched#1' },
      ], { pass: 2, commit: '2222222' }),
      row('review', 40, [
        { fingerprint: 'src/b.ts:20:skipped-transition', severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'specialist', ledger_id: 'p3/specialist-batched#1' },
        { fingerprint: 'src/y.ts:49:outside-voice', severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'outside-voice', ledger_id: 'p3/outside-voice#1' },
      ], { pass: 3, commit: '3333333' }),
    ];
    const ledgers = [
      [blocker('p1', 'specialist-batched#1', 'src/a.ts:10')],
      [blocker('p2', 'outside-voice#1', 'src/c.ts:30')],
      [blocker('p3', 'specialist-batched#1', 'src/b.ts:20'), blocker('p3', 'outside-voice#1', 'src/y.ts:49')],
    ];
    const passes: LedgerPass[] = [
      { ...pass(0, ['p1/specialist-batched#1']), name: 'p1', judged: true },
      { ...pass(19, ['p2/outside-voice#1', 'p2/specialist-batched#1']), name: 'p2', judged: true },
      { ...pass(39, ['p3/specialist-batched#1', 'p3/outside-voice#1']), name: 'p3', judged: true },
    ];
    const s = summarizeReviewLoop(rows, SINCE, ledgers, passes);
    expect({
      passes: s.passes,
      blocking_found: s.blocking_found,
      fixed: s.fixed,
      deferred: s.deferred,
      noted: s.noted,
      unrecorded: s.unrecorded,
      unbound: s.unbound,
    }).toEqual({
      passes: 3,
      blocking_found: 4,
      fixed: 1,
      deferred: 1,
      noted: 1,
      unrecorded: undefined,
      unbound: undefined,
    });
    expect(s.open).toEqual([
      { id: 'p3/specialist-batched#1', fingerprint: 'src/b.ts:20:skipped-transition' },
      { id: 'p3/outside-voice#1', fingerprint: 'src/y.ts:49:outside-voice' },
    ]);
  });

  test('two distinct adversarial-review rows on the same commit with colliding bare ledger_ids are not dropped by row dedupe', () => {
    const rows = [
      row('review', 1, [], { pass: 1, commit: 'aaaaaaa' }),
      row('adversarial-review', 10, [{ fingerprint: 'src/a.ts:10:outside-voice', severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'outside-voice', ledger_id: 'outside-voice#1' }], { commit: 'aaaaaaa' }),
      row('adversarial-review', 20, [{ fingerprint: 'src/b.ts:20:outside-voice', severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'outside-voice', ledger_id: 'outside-voice#1' }], { commit: 'aaaaaaa' }),
    ];
    const s = summarizeReviewLoop(rows, SINCE);
    expect(s.blocking_found).toBe(2);
    expect(s.open).toEqual(['src/a.ts:10:outside-voice', 'src/b.ts:20:outside-voice']);
  });

  test('bare Review-Finding trailer fails closed when a bound finding and an unbound bare finding share the bare id', () => {
    const p1 = { ...pass(10, ['p1/outside-voice#1']), name: 'p1' };
    const l1 = [{ id: 'outside-voice#1', key: 'p1/outside-voice#1', locus: 'src/a.ts:10' }];
    const rows = [
      row('review', 15, [{ fingerprint: 'src/a.ts:10:outside-voice', severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'outside-voice', ledger_id: 'p1/outside-voice#1' }], { pass: 1, commit: '1111111' }),
      row('adversarial-review', 25, [{ fingerprint: 'src/b.ts:20:outside-voice', severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'outside-voice', ledger_id: 'outside-voice#1' }], { commit: '2222222' }),
    ];
    const trailers = [{ finding: 'outside-voice#1', reader: 'outside-voice', commit: 'eeeeeeeeeeee' }];
    const s = summarizeReviewLoop(rows, SINCE, [l1], [p1], trailers);
    expect(s.fixed).toBe(0);
    expect(s.unbound?.some(u => /trailer eeeeeeeeeeee.*matches multiple findings/.test(u))).toBe(true);

    // A bare trailer also fails closed when the only matching finding is an unbound bare finding.
    const unboundOnly = summarizeReviewLoop(
      [row('review', 15, [{ fingerprint: 'src/b.ts:20:outside-voice', severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'outside-voice', ledger_id: 'outside-voice#1' }], { pass: 1, commit: '2222222' })],
      SINCE,
      [],
      [],
      trailers,
    );
    expect(unboundOnly.fixed).toBe(0);
    expect(unboundOnly.unbound?.some(u => /trailer eeeeeeeeeeee.*cannot bind to unbound finding/.test(u))).toBe(true);
  });

  test('two legacy voice rows on the same commit with bare ledger_id and no path or fingerprint are not dropped by row dedupe', () => {
    const rows = [
      row('review', 1, [], { pass: 1, commit: 'aaaaaaa' }),
      row('adversarial-review', 10, [{ severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'adversarial-native', ledger_id: 'adversarial-native#1' }], { commit: 'aaaaaaa' }),
      row('adversarial-review', 20, [{ severity: 'CRITICAL', action: 'fixed', blocking: true, raised_by: 'adversarial-native', ledger_id: 'adversarial-native#1' }], { commit: 'aaaaaaa' }),
    ];
    const s = summarizeReviewLoop(rows, SINCE);
    expect(s.blocking_found).toBe(2);
    expect(s.fixed).toBe(1);
    expect(s.open).toEqual(['unbound:r2:adversarial-native#1']);
    expect(s.unbound?.length).toBe(2);
  });

  test('bare Review-Finding trailer fails closed when pass 1 paired by locus to an id-less row and pass 2 holds the same bare id', () => {
    const p1 = { ...pass(0, ['p1/outside-voice#1']), name: 'p1', judged: true };
    const p2 = { ...pass(20, ['p2/outside-voice#1']), name: 'p2', judged: true };
    const l1 = [blocker('p1', 'outside-voice#1', 'src/a.ts:10')];
    const l2 = [blocker('p2', 'outside-voice#1', 'src/b.ts:20')];
    const rows = [
      row('review', 5, [{ fingerprint: 'src/a.ts:10:outside-voice', severity: 'CRITICAL', action: 'fixed', blocking: true, raised_by: 'outside-voice' }], { pass: 1, commit: '1111111' }),
      row('review', 25, [], { pass: 2, commit: '2222222' }),
    ];
    const trailers = parseFixTrailers('deadbeef1234567890', ['outside-voice#1 reader=outside-voice']);
    const s = summarizeReviewLoop(rows, SINCE, [l1, l2], [p1, p2], trailers);
    expect(s.blocking_found).toBe(2);
    expect(s.fixed).toBe(1);
    expect(s.unrecorded).toBe(1);
    expect(s.unbound?.some(u => u.includes('trailer deadbeef1234') && u.includes('p1/outside-voice#1') && u.includes('p2/outside-voice#1'))).toBe(true);
  });

  test('dedupe preserves chronological order on open -> fixed -> open, keeps single round on disposition update, and collapses identical unidentified re-logs', () => {
    const p1 = { ...pass(0, ['p1/outside-voice#1']), name: 'p1', judged: true };
    const l1 = [blocker('p1', 'outside-voice#1', 'src/a.ts:10')];
    const fOpen = { fingerprint: 'src/a.ts:10:outside-voice', severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'outside-voice', ledger_id: 'outside-voice#1' };
    const fFixed = { ...fOpen, action: 'fixed' };

    // open -> fixed on same pass/commit/bare ID keeps passes=1, rounds=1, fixed=1 (no round inflation).
    const sFixed = summarizeReviewLoop([
      row('review', 10, [fOpen], { pass: 1, commit: '1111111' }),
      row('review', 20, [fFixed], { pass: 1, commit: '1111111' }),
    ], SINCE, [l1], [p1]);
    expect({ passes: sFixed.passes, rounds: sFixed.rounds, blocking_found: sFixed.blocking_found, fixed: sFixed.fixed, open: sFixed.open })
      .toEqual({ passes: 1, rounds: 1, blocking_found: 1, fixed: 1, open: undefined });

    // open -> fixed -> open preserves the newest open at the end (never hidden behind an earlier fixed).
    const sReopened = summarizeReviewLoop([
      row('review', 10, [fOpen], { pass: 1, commit: '1111111' }),
      row('review', 20, [fFixed], { pass: 1, commit: '1111111' }),
      row('review', 30, [fOpen], { pass: 1, commit: '1111111' }),
    ], SINCE, [l1], [p1]);
    expect(sReopened.passes).toBe(1);
    expect(sReopened.open).toEqual([{ id: 'p1/outside-voice#1', fingerprint: 'src/a.ts:10:outside-voice' }]);

    // Even when a reopened row on an earlier commit re-hits an earlier key after a fixed row on another commit, last occurrence stays last.
    const sCrossCommitReopen = summarizeReviewLoop([
      row('review', 10, [fOpen], { pass: 1, commit: '1111111' }),
      row('review', 20, [fFixed], { pass: 1, commit: '2222222' }),
      row('review', 30, [fOpen], { pass: 1, commit: '1111111' }),
    ], SINCE, [l1], [p1]);
    expect(sCrossCommitReopen.open).toEqual([{ id: 'p1/outside-voice#1', fingerprint: 'src/a.ts:10:outside-voice' }]);

    // Identical re-logged unidentified bare-ID row collapses to 1 (#3911).
    const dup = row('adversarial-review', 10, [{ severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'adversarial-native', ledger_id: 'adversarial-native#1' }], { commit: 'aaaaaaa' });
    const sDup = summarizeReviewLoop([row('review', 1, [], { pass: 1, commit: 'aaaaaaa' }), dup, { ...dup }], SINCE);
    expect(sDup.blocking_found).toBe(1);
    expect(sDup.open?.length).toBe(1);
  });

  test('bare Review-Finding trailer still credits a unique blocker when another pass only collected an informational finding under the same bare id', () => {
    const p1 = { ...pass(0, ['p1/specialist-batched#1']), name: 'p1', judged: true };
    const p2 = { ...pass(20, ['p2/specialist-batched#1']), name: 'p2', judged: true };
    const l1: LedgerBlocker[] = []; // p1/specialist-batched#1 was informational (no blocker)
    const l2 = [blocker('p2', 'specialist-batched#1', 'src/b.ts:20')];
    const rows = [
      row('review', 5, [], { pass: 1, commit: '1111111' }),
      row('review', 25, [], { pass: 2, commit: '2222222' }),
    ];
    const trailers = parseFixTrailers('deadbeef1234567890', ['specialist-batched#1 reader=specialist']);
    const s = summarizeReviewLoop(rows, SINCE, [l1, l2], [p1, p2], trailers);
    expect(s.blocking_found).toBe(1);
    expect(s.fixed).toBe(1);
    expect(s.unrecorded).toBeUndefined();
    expect(s.unbound).toBeUndefined();
  });

  test('a reader id whose name is also a role is bare: only a fix-check pass directory may share a role name', () => {
    // why_new=the parser took any <role>/<role> prefix for a pass directory, so the named readers targeted/targeted
    // (the targeted-only read's dispatch) and specialist/cross-cutting were logged bare and collided across passes.
    for (const bare of ['targeted/targeted#1', 'specialist/cross-cutting#1', 'specialist/red-team#1', 'red-team/red-team#2', 'outside-voice/outside-voice#1', 'outside-voice/astra-read-only#1', 'audit/perf#1', 'specialist/security#1/2#1', 'adversarial-native#2#1', 'fix-check/security#1']) {
      expect(parsePassQualifiedLedgerId(bare)).toBeNull();
    }
    expect(parsePassQualifiedLedgerId('p1/audit/perf#1')).toEqual({ passDir: 'p1', bareId: 'audit/perf#1' });
    expect(parsePassQualifiedLedgerId('fix-check/audit/perf#1')).toEqual({ passDir: 'fix-check', bareId: 'audit/perf#1' });
    const auditLegacy = summarizeReviewLoop([
      row('review', 5, [{ fingerprint: 'src/x.ts:5:perf', severity: 'CRITICAL', blocking: true, action: 'deferred', raised_by: 'audit', ledger_id: 'audit/perf#1' }], { pass: 1, commit: '1111111' }),
    ], SINCE, [[blocker('p1', 'audit/perf#1', 'src/x.ts:5')]], [{ ...pass(0, ['p1/audit/perf#1']), name: 'p1', judged: true }]);
    expect({ found: auditLegacy.blocking_found, deferred: auditLegacy.deferred, unrecorded: auditLegacy.unrecorded, unbound: auditLegacy.unbound }).toEqual({ found: 1, deferred: 1, unrecorded: undefined, unbound: undefined });
    expect(parsePassQualifiedLedgerId('p1/targeted/targeted#1')).toEqual({ passDir: 'p1', bareId: 'targeted/targeted#1' });
    expect(parsePassQualifiedLedgerId('p2/specialist/cross-cutting#1')).toEqual({ passDir: 'p2', bareId: 'specialist/cross-cutting#1' });
    expect(parsePassQualifiedLedgerId('p1-voices/outside-voice/astra-read-only#1')).toEqual({ passDir: 'p1-voices', bareId: 'outside-voice/astra-read-only#1' });
    expect(parsePassQualifiedLedgerId('fix-check/fix-check#1')).toEqual({ passDir: 'fix-check', bareId: 'fix-check#1' });
    expect(parsePassQualifiedLedgerId('fix-check/targeted/targeted#1')).toEqual({ passDir: 'fix-check', bareId: 'targeted/targeted#1' });
    expect(parsePassQualifiedLedgerId('fc2/fix-check#1')).toEqual({ passDir: 'fc2', bareId: 'fix-check#1' });

    // Two passes that each logged the bare named-reader id stay apart and bind to their own pass.
    const rows = [
      row('review', 1, [{ fingerprint: 'src/a.ts:10:targeted', severity: 'CRITICAL', action: 'fixed', blocking: true, raised_by: 'targeted', ledger_id: 'targeted/targeted#1' }], { pass: 1, commit: '1111111' }),
      row('review', 20, [{ fingerprint: 'src/b.ts:20:targeted', severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'targeted', ledger_id: 'targeted/targeted#1' }], { pass: 2, commit: '2222222' }),
    ];
    const s = summarizeReviewLoop(rows, SINCE,
      [[blocker('p1', 'targeted/targeted#1', 'src/a.ts:10')], [blocker('p2', 'targeted/targeted#1', 'src/b.ts:20')]],
      [{ ...pass(0, ['p1/targeted/targeted#1']), name: 'p1', judged: true }, { ...pass(19, ['p2/targeted/targeted#1']), name: 'p2', judged: true }]);
    expect({ found: s.blocking_found, fixed: s.fixed, unrecorded: s.unrecorded, unbound: s.unbound }).toEqual({ found: 2, fixed: 1, unrecorded: undefined, unbound: undefined });
    expect(s.open).toEqual([{ id: 'p2/targeted/targeted#1', fingerprint: 'src/b.ts:20:targeted' }]);

    // A run whose pass directory is itself named after a role: a ledger_id that is exactly a key its ledger holds still pairs with
    // that entry, and an unclassified open row stays a blocker either way (by the exact key, or by the bare id it could not bind).
    const roleDir = { ...pass(30, ['targeted/targeted#1']), name: 'targeted', judged: true, targetedOnly: true as const };
    const roleLedger = [[], [blocker('targeted', 'targeted#1', 'src/c.ts:30')]];
    const unclassified = (ledger_id: string) => [row('review', 1, [], { pass: 1, commit: '1111111' }), row('review', 35, [{ fingerprint: 'src/c.ts:30:targeted', severity: 'High', action: 'open', raised_by: 'targeted', ledger_id }], { pass: 1, commit: '1111111' })];
    const exact = summarizeReviewLoop(unclassified('targeted/targeted#1'), SINCE, roleLedger, [{ ...pass(0, []), name: 'p1', judged: true }, roleDir]);
    expect({ found: exact.blocking_found, open: exact.open, unbound: exact.unbound, unrecorded: exact.unrecorded }).toEqual({ found: 1, open: [{ id: 'targeted/targeted#1', fingerprint: 'src/c.ts:30:targeted' }], unbound: undefined, unrecorded: undefined });
    const bareInRoleDir = summarizeReviewLoop(unclassified('targeted#1'), SINCE, roleLedger, [{ ...pass(0, []), name: 'p1', judged: true }, roleDir]);
    expect(bareInRoleDir.open).toEqual(['src/c.ts:30:targeted']);
    expect(bareInRoleDir.unbound?.some(u => u.includes('matches no entry in pass p1 (candidates: targeted/targeted#1)'))).toBe(true);
  });

  test('two legacy rows at different places never merge under one locationless ledger entry', () => {
    // why_new=a ledger blocker with no path:line bound both rows to one key, so the open row was reported under the fixed row's fingerprint.
    const p1 = { ...pass(0, ['p1/outside-voice#1']), name: 'p1', judged: true };
    const l1 = [blocker('p1', 'outside-voice#1', null)];
    const fixedA = { fingerprint: 'src/a.ts:10:outside-voice', severity: 'CRITICAL', action: 'fixed', blocking: true, raised_by: 'outside-voice', ledger_id: 'outside-voice#1' };
    const openB = { fingerprint: 'src/b.ts:20:outside-voice', severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'outside-voice', ledger_id: 'outside-voice#1' };
    const s = summarizeReviewLoop([
      row('review', 5, [fixedA], { pass: 1, commit: '1111111' }),
      row('adversarial-review', 10, [openB], { pass: 1, commit: '1111111' }),
    ], SINCE, [l1], [p1]);
    expect(s.open).toEqual(['src/b.ts:20:outside-voice']);
    expect(s.fixed).toBe(1);
    expect(s.unbound).toEqual(['ledger_id outside-voice#1 (src/b.ts:20:outside-voice): bare ledger_id conflicts with the finding already bound to p1/outside-voice#1 (src/b.ts:20 vs src/a.ts:10)']);
    // A ruling on the fixed row's fingerprint or on the shared ledger id never closes the open row.
    expect(unruledOpenBlockers(s as unknown as Record<string, unknown>, [{ finding: 'src/a.ts:10:outside-voice' }, { finding: 'p1/outside-voice#1' }, { finding: 'outside-voice#1' }])).toEqual(['src/b.ts:20:outside-voice']);
    expect(unruledOpenBlockers(s as unknown as Record<string, unknown>, [{ finding: 'src/b.ts:20:outside-voice' }])).toEqual([]);

    // The other order: the open row binds first and keeps its own fingerprint; the later row at another place is left out of it.
    const reversed = summarizeReviewLoop([
      row('adversarial-review', 5, [openB], { pass: 1, commit: '1111111' }),
      row('review', 10, [fixedA], { pass: 1, commit: '1111111' }),
    ], SINCE, [l1], [p1]);
    expect(reversed.open).toEqual([{ id: 'p1/outside-voice#1', fingerprint: 'src/b.ts:20:outside-voice' }]);
    expect(reversed.unbound?.length).toBe(1);

    // A row with no path or fingerprint cannot be told apart from the located one, so it does not join it either.
    const nameless = summarizeReviewLoop([
      row('review', 5, [fixedA], { pass: 1, commit: '1111111' }),
      row('adversarial-review', 10, [{ severity: 'CRITICAL', action: 'open', blocking: true, raised_by: 'outside-voice', ledger_id: 'outside-voice#1' }], { pass: 1, commit: '1111111' }),
    ], SINCE, [l1], [p1]);
    expect(nameless.open).toEqual(['unbound:p1:outside-voice#1']);
    expect(nameless.unbound?.length).toBe(1);

    // Mixed bare + qualified at conflicting places under a locationless ledger never silently erase an open blocker in either order.
    const openA = { ...fixedA, action: 'open' };
    const fixedBQual = { ...openB, action: 'fixed', ledger_id: 'p1/outside-voice#1' };
    const bareThenQual = summarizeReviewLoop([
      row('adversarial-review', 5, [openA], { pass: 1, commit: '1111111' }),
      row('review', 10, [fixedBQual], { pass: 1, commit: '2222222' }),
    ], SINCE, [l1], [p1]);
    const qualThenBare = summarizeReviewLoop([
      row('review', 5, [fixedBQual], { pass: 1, commit: '1111111' }),
      row('adversarial-review', 10, [openA], { pass: 1, commit: '2222222' }),
    ], SINCE, [l1], [p1]);
    expect({ found: bareThenQual.blocking_found, fixed: bareThenQual.fixed, open: bareThenQual.open, unbound: bareThenQual.unbound })
      .toEqual({ found: qualThenBare.blocking_found, fixed: qualThenBare.fixed, open: qualThenBare.open, unbound: qualThenBare.unbound });
    expect(bareThenQual.open).toEqual(['src/a.ts:10:outside-voice']);
    expect(bareThenQual.unbound?.length).toBe(1);

    // An unclassified open legacy bare row demoted by a conflicting pass-qualified row still stays open.
    const unclOpenA = { fingerprint: 'src/a.ts:10:outside-voice', severity: 'High', action: 'open', raised_by: 'outside-voice', ledger_id: 'outside-voice#1' };
    const unclDemoted = summarizeReviewLoop([
      row('adversarial-review', 5, [unclOpenA], { pass: 1, commit: '1111111' }),
      row('review', 10, [fixedBQual], { pass: 1, commit: '2222222' }),
    ], SINCE, [l1], [p1]);
    expect(unclDemoted.open).toEqual(['src/a.ts:10:outside-voice']);
    expect(unclDemoted.unbound?.length).toBe(1);

    // Fixed bare at A followed by open qualified at B also isolates the conflicting bare row rather than merging two files.
    const mixedConflict = summarizeReviewLoop([
      row('review', 5, [fixedA], { pass: 1, commit: '1111111' }),
      row('review', 10, [{ ...openB, ledger_id: 'p1/outside-voice#1' }], { pass: 1, commit: '2222222' }),
    ], SINCE, [l1], [p1]);
    expect(mixedConflict.open).toEqual([{ id: 'p1/outside-voice#1', fingerprint: 'src/b.ts:20:outside-voice' }]);
    expect(mixedConflict.fixed).toBe(1);
    expect(mixedConflict.unbound?.length).toBe(1);

    // At the same place, a pass-qualified row merges cleanly and its fingerprint replaces the legacy bare row's fingerprint.
    const mixedSamePlace = summarizeReviewLoop([
      row('review', 5, [{ ...fixedA, fingerprint: 'src/a.ts:10:legacy-cat' }], { pass: 1, commit: '1111111' }),
      row('review', 10, [{ ...openA, ledger_id: 'p1/outside-voice#1' }], { pass: 1, commit: '2222222' }),
    ], SINCE, [l1], [p1]);
    expect(mixedSamePlace.open).toEqual([{ id: 'p1/outside-voice#1', fingerprint: 'src/a.ts:10:outside-voice' }]);
    expect(mixedSamePlace.unbound).toBeUndefined();

    // Control: when the ledger carries a concrete locus that verified the bare row, a shifted pass-qualified fix row still closes it.
    const locatedLedger = [blocker('p1', 'outside-voice#1', 'src/a.ts:10')];
    const shifted = summarizeReviewLoop([
      row('adversarial-review', 5, [openA], { pass: 1, commit: '1111111' }),
      row('review', 10, [{ ...fixedA, fingerprint: 'src/a.ts:15:outside-voice', ledger_id: 'p1/outside-voice#1' }], { pass: 1, commit: '2222222' }),
    ], SINCE, [locatedLedger], [p1]);
    expect({ found: shifted.blocking_found, fixed: shifted.fixed, open: shifted.open, unbound: shifted.unbound }).toEqual({ found: 1, fixed: 1, open: undefined, unbound: undefined });

    // Control: the same finding re-logged at the same place still merges (open, then fixed).
    const same = summarizeReviewLoop([
      row('adversarial-review', 5, [openB], { pass: 1, commit: '1111111' }),
      row('review', 10, [{ ...openB, action: 'fixed' }], { pass: 1, commit: '1111111' }),
    ], SINCE, [l1], [p1]);
    expect({ found: same.blocking_found, fixed: same.fixed, open: same.open, unbound: same.unbound }).toEqual({ found: 1, fixed: 1, open: undefined, unbound: undefined });
  });

  test('an unclassified open legacy row whose bare id names a ledger blocker stays open', () => {
    // why_new=the row was left out of pairing (it could not be bound) and out of the blockers (no CRITICAL, no blocking flag),
    // so open was empty beside unrecorded=1 and the receipt, which reads open, would have been written.
    const p1 = { ...pass(0, ['p1/outside-voice#1']), name: 'p1', judged: true };
    const l1 = [blocker('p1', 'outside-voice#1', 'src/b.ts:20')];
    const voice = (extra: Record<string, unknown> = {}) => row('adversarial-review', 10, [{ fingerprint: 'src/b.ts:20:outside-voice', severity: 'High', action: 'open', raised_by: 'outside-voice', ledger_id: 'outside-voice#1', ...extra }], { commit: '1111111' });
    const s = summarizeReviewLoop([row('review', 5, [], { pass: 1, commit: '1111111' }), voice()], SINCE, [l1], [p1]);
    expect(s.open).toEqual(['src/b.ts:20:outside-voice']);
    expect(s.unbound?.some(u => u.includes('missing pass'))).toBe(true);
    expect(s.unrecorded).toBe(1);

    // Controls: a row its lead classified below the floor, and a bare id no ledger blocker holds, do not block.
    const below = summarizeReviewLoop([row('review', 5, [], { pass: 1, commit: '1111111' }), voice({ blocking: false })], SINCE, [l1], [p1]);
    expect(below.open).toBeUndefined();
    const informational = summarizeReviewLoop([row('review', 5, [], { pass: 1, commit: '1111111' }), voice()], SINCE, [[]], [p1]);
    expect(informational.open).toBeUndefined();
  });

  test('a review row carrying a queued voice finding binds to the pass voices ledger', () => {
    // why_new=only voice and late-defer rows could match pN-voices, so the review row that Step 9.4 writes for a queued
    // voice finding stayed unbound: the blocker counted twice and the original stayed open.
    const voices = { ...pass(10, ['p1-voices/outside-voice#1']), name: 'p1-voices', judged: true };
    const p1 = { ...pass(0, []), name: 'p1', judged: true };
    const lv = [blocker('p1-voices', 'outside-voice#1', 'src/a.ts:10')];
    const f = { fingerprint: 'src/a.ts:10:outside-voice', severity: 'CRITICAL', blocking: true, raised_by: 'outside-voice', ledger_id: 'outside-voice#1' };
    const s = summarizeReviewLoop([
      row('review', 1, [], { pass: 1, commit: '1111111' }),
      row('adversarial-review', 12, [{ ...f, action: 'open' }], { pass: 1, commit: '1111111' }),
      row('review', 20, [{ ...f, action: 'deferred', issue: 7 }], { pass: 1, commit: '2222222' }),
    ], SINCE, [[], lv], [p1, voices]);
    expect({ found: s.blocking_found, deferred: s.deferred, open: s.open, unbound: s.unbound, unrecorded: s.unrecorded }).toEqual({ found: 1, deferred: 1, open: undefined, unbound: undefined, unrecorded: undefined });

    // The readers of an open blocker agree with the summary on which rows hold it.
    const id = 'p1-voices/outside-voice#1';
    expect(rowFindingMatchesOpenId({ skill: 'review', pass: 1 }, f, id, f.fingerprint)).toBe(true);
    expect(rowFindingMatchesOpenId({ skill: 'adversarial-review', pass: '1' }, f, id, f.fingerprint)).toBe(true);
    expect(rowFindingMatchesOpenId({ skill: 'review', pass: 2 }, f, id, f.fingerprint)).toBe(false);
    expect(rowFindingMatchesOpenId({ skill: 'review-fix-check', pass: 1 }, f, id, f.fingerprint)).toBe(false);
    expect(rowFindingMatchesOpenId({ skill: 'review', pass: 1 }, { ...f, fingerprint: 'src/z.ts:9:other' }, id, f.fingerprint)).toBe(false);

    // When the pass ledger and its voices ledger both hold the bare id, a review row cannot choose: unbound, never guessed.
    const both = summarizeReviewLoop([
      row('review', 20, [{ ...f, action: 'deferred', issue: 7 }], { pass: 1, commit: '2222222' }),
    ], SINCE, [[blocker('p1', 'outside-voice#1', 'src/a.ts:10')], lv], [{ ...p1, ids: ['p1/outside-voice#1'] }, voices]);
    expect(both.unbound?.some(u => u.includes('matches multiple ledger entries (p1/outside-voice#1, p1-voices/outside-voice#1)'))).toBe(true);
    expect(both.unrecorded).toBe(2);
  });
});

describe('pass-pN and pass-pN-voices directory matching', () => {
  const TREE_1 = '1'.repeat(40);
  const TREE_2 = '2'.repeat(40);
  const TREE_3 = '3'.repeat(40);
  const WORK = '/tmp/pass-dir-fixture';

  function writePassLedger(root: string, dirName: string, tree: string, readers: Array<{ reader: string; role: string; blocked?: boolean }>): string {
    const dir = path.join(root, dirName);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'review-ledger.jsonl');
    const mergedFile = path.join(dir, 'merged.jsonl');
    const judgedFile = path.join(dir, 'judged.jsonl');
    fs.writeFileSync(mergedFile, '');
    fs.writeFileSync(judgedFile, '');
    const fullTree = `${tree} ${WORK}`;
    for (const r of readers) {
      appendEvent(file, { event: 'rendered', reader: r.reader, role: r.role, sha256: 'a'.repeat(64), tree: fullTree, verdict: 1 });
      if (r.blocked) {
        appendEvent(file, { event: 'blocked', kind: 'pre_dispatch_incompatible', reader: r.reader, role: r.role, pass: dirName, brief_sha: 'a'.repeat(64), reason: 'blocked in fixture', review_complete: false, next_action: 'escalate' });
      } else {
        appendEvent(file, { event: 'sent', reader: r.reader, sha256: 'a'.repeat(64), rendered: 'a'.repeat(64), match: true });
        const outFile = path.join(dir, `${r.reader}.md`);
        const body = `REVIEWED_TREE: ${fullTree}\nREVIEW_VERDICT: blocking=0\n\n${r.role === 'outside-voice' ? 'Recommendation: ship.' : 'NO FINDINGS'}\n`;
        fs.writeFileSync(outFile, body);
        collect(file, r.reader, body, mergedFile, outFile, undefined, { expected: fullTree, reported: fullTree, ok: true, moved: false }, true, r.role === 'outside-voice' ? { provider: 'anthropic', model: 'anthropic/claude-opus-5-5', family: 'anthropic', native_model: 'google/gemini-4-neon', native_family: 'google' } : undefined);
      }
    }
    if (!readers.some(r => r.blocked)) {
      recordJudgment(file, [], [], judgedFile, mergedFile);
    }
    return file;
  }

  test('PASS_DIR_RE and parsePassDir accept pN/pass-pN(+voices) and reject invalid names', () => {
    for (const [name, expected] of [
      ['p1', { pass: 1, voices: false }],
      ['p12', { pass: 12, voices: false }],
      ['p2-voices', { pass: 2, voices: true }],
      ['pass-p1', { pass: 1, voices: false }],
      ['pass-p12', { pass: 12, voices: false }],
      ['pass-p1-voices', { pass: 1, voices: true }],
      ['pass-p2-voices', { pass: 2, voices: true }],
    ] as const) {
      expect(PASS_DIR_RE.test(name), name).toBe(true);
      expect(parsePassDir(name), name).toEqual(expected);
    }
    for (const bad of ['p0', 'pass-p0', 'p0-voices', 'pass-p0-voices', 'p01', 'pass-p02', 'pass-p02-voices', 'pass-1', 'pass-p', 'pass-p1-extra', 'myp1', 'targeted', 'custom-review']) {
      expect(PASS_DIR_RE.test(bad), bad).toBe(false);
      expect(parsePassDir(bad), bad).toBeNull();
    }
    expect(parsePassDir('p9007199254740992')).toBeNull();
    expect(parsePassDir('pass-p9007199254740992')).toBeNull();
    for (const malformed of ['p0', 'p01', 'pass-p0', 'pass-p01', 'pass-p01-voices', 'pass-1', 'P1', 'p9007199254740992']) {
      expect(isMalformedPassDir(malformed), malformed).toBe(true);
    }
    for (const okOrNonPass of ['p1', 'pass-p1', 'p1-voices', 'pass-p1-voices', 'fc', 'fix-check', 'targeted', 'alias']) {
      expect(isMalformedPassDir(okOrNonPass), okOrNonPass).toBe(false);
    }
  });

  test('evaluateRunStages binds pass-pN/pass-pN-voices, supersedes across prefixes, and fails closed on duplicate slots', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pass-dir-stages-'));
    try {
      const p1 = writePassLedger(root, 'pass-p1', TREE_1, [{ reader: 'specialist-batched', role: 'specialist-batched' }]);
      const p1v = writePassLedger(root, 'pass-p1-voices', TREE_1, [{ reader: 'outside-voice', role: 'outside-voice' }]);
      const bound = evaluateRunStages({ ledgers: [p1, p1v], currentTree: `${TREE_1} ${WORK}`, workdirClean: true });
      expect(bound?.review_complete).toBe(true);
      expect(bound?.bound.map(s => s.reader).sort()).toEqual(['outside-voice', 'specialist-batched']);

      const p2 = writePassLedger(root, 'p2', TREE_2, [{ reader: 'specialist-batched', role: 'specialist-batched' }]);
      const superseded = evaluateRunStages({ ledgers: [p1, p1v, p2], currentTree: `${TREE_2} ${WORK}`, workdirClean: true });
      expect(superseded?.review_complete).toBe(true);
      expect(superseded?.bound.map(s => s.reader)).toEqual(['specialist-batched']);

      const dupRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pass-dir-dup-'));
      try {
        const d1 = writePassLedger(dupRoot, 'p1', TREE_1, [{ reader: 'specialist-batched', role: 'specialist-batched', blocked: true }]);
        const d2 = writePassLedger(dupRoot, 'pass-p1', TREE_1, [{ reader: 'specialist-batched', role: 'specialist-batched' }]);
        const dup = evaluateRunStages({ ledgers: [d1, d2], currentTree: `${TREE_1} ${WORK}`, workdirClean: true });
        expect(dup?.review_complete).toBe(false);
        expect(dup?.incomplete.some(s => s.reason === 'duplicate_pass_dir' && s.owner === 'owner')).toBe(true);
      } finally {
        fs.rmSync(dupRoot, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('summarizeReviewLoop, bareLedgerIdMatchesPassDir, and evaluateReviewRun support pass-pN/pass-pN-voices and refuse duplicate slots', () => {
    const f = { fingerprint: 'src/a.ts:10:outside-voice', severity: 'CRITICAL', blocking: true, raised_by: 'outside-voice', ledger_id: 'outside-voice#1' };
    const s = summarizeReviewLoop(
      [row('review', 1, [], { pass: 1, commit: '1111111' }), row('adversarial-review', 12, [{ ...f, action: 'deferred', issue: 7 }], { pass: 1, commit: '1111111' })],
      SINCE,
      [[], [blocker('pass-p1-voices', 'outside-voice#1', 'src/a.ts:10')]],
      [{ ...pass(0, []), name: 'pass-p1', judged: true }, { ...pass(10, ['pass-p1-voices/outside-voice#1']), name: 'pass-p1-voices', judged: true }],
    );
    expect({ found: s.blocking_found, deferred: s.deferred, open: s.open, unbound: s.unbound }).toEqual({ found: 1, deferred: 1, open: undefined, unbound: undefined });
    expect(bareLedgerIdMatchesPassDir('pass-p1', { skill: 'review-fix-check' })).toBe(true);
    expect(bareLedgerIdMatchesPassDir('pass-p1-voices', { skill: 'review-fix-check' })).toBe(false);
    expect(rowFindingMatchesOpenId({ skill: 'adversarial-review', pass: 1 }, f, 'pass-p1-voices/outside-voice#1', f.fingerprint)).toBe(true);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pass-dir-elig-'));
    try {
      const p2 = writePassLedger(root, 'pass-p2', TREE_2, [{ reader: 'specialist-batched', role: 'specialist-batched' }]);
      const p2v = writePassLedger(root, 'pass-p2-voices', TREE_2, [{ reader: 'outside-voice', role: 'outside-voice' }]);
      const p2Bad = writePassLedger(root, 'pass-p3', TREE_3, [{ reader: 'specialist-batched', role: 'specialist-batched' }]);
      const p2Dup = writePassLedger(root, 'p2', TREE_2, [{ reader: 'specialist-batched', role: 'specialist-batched' }]);
      const baseSummary = { passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen' as const, ledgers_read: 2, review_complete: true, review_tree: `${TREE_2} ${WORK}` };
      const pass2Row = { skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', completed: true, converged: true, tree: TREE_2, wtree: TREE_2, commit_full: 'a'.repeat(40), status: 'clean', findings: [], review_binding: { state: 'verified', started_at: at(5), start_wtree: TREE_2, end_wtree: TREE_2 } };
      expect(evaluateReviewRun({ summary: baseSummary, rows: [pass2Row], files: [p2, p2v], run: root, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false })).toEqual({ mode: 'strict' });
      expect(evaluateReviewRun({ summary: baseSummary, rows: [pass2Row, { ...pass2Row, pass: 3, review_binding: { state: 'verified', started_at: at(15), start_wtree: TREE_2, end_wtree: TREE_2 } }], files: [p2Bad], run: root, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false })).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });
      expect(evaluateReviewRun({ summary: baseSummary, rows: [pass2Row], files: [p2, p2Dup], run: root, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false })).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });

      // Duplicate voices slot (p2-voices + pass-p2-voices) and malformed pass dirs (p01, pass-1) fail closed.
      const p2vDup = writePassLedger(root, 'p2-voices', TREE_2, [{ reader: 'outside-voice', role: 'outside-voice' }]);
      expect(evaluateReviewRun({ summary: baseSummary, rows: [pass2Row], files: [p2, p2v, p2vDup], run: root, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false })).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
      const malformedP01 = writePassLedger(root, 'p01', TREE_2, [{ reader: 'specialist-batched', role: 'specialist-batched' }]);
      expect(evaluateReviewRun({ summary: baseSummary, rows: [pass2Row], files: [p2, malformedP01], run: root, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false })).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });

      // Symlink alias sorting before p2 and symlinked pass-p2 -> p2 still refuse REVIEW_EVIDENCE_AMBIGUOUS.
      const aliasDir = path.join(root, 'alias');
      fs.mkdirSync(aliasDir, { recursive: true });
      const aliasLedger = path.join(aliasDir, 'review-ledger.jsonl');
      fs.symlinkSync(p2Dup, aliasLedger);
      expect(evaluateReviewRun({ summary: baseSummary, rows: [pass2Row], files: [aliasLedger, p2Dup, p2], run: root, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false })).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
      const symRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pass-dir-sym-'));
      try {
        const realP2 = writePassLedger(symRoot, 'p2', TREE_2, [{ reader: 'specialist-batched', role: 'specialist-batched' }]);
        fs.mkdirSync(path.join(symRoot, 'pass-p2'), { recursive: true });
        const symPassP2 = path.join(symRoot, 'pass-p2', 'review-ledger.jsonl');
        fs.symlinkSync(realP2, symPassP2);
        expect(evaluateReviewRun({ summary: baseSummary, rows: [pass2Row], files: [realP2, symPassP2], run: symRoot, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false })).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
        const symStages = evaluateRunStages({ ledgers: [realP2, symPassP2], currentTree: `${TREE_2} ${WORK}`, workdirClean: true });
        expect(symStages?.review_complete).toBe(false);
        expect(symStages?.incomplete.some(s => s.reason === 'duplicate_pass_dir' && s.owner === 'lane')).toBe(true);
      } finally {
        fs.rmSync(symRoot, { recursive: true, force: true });
      }

      // receiptReviewProblem legacy proof.pass accepts pass-p1 and rejects pass-p1-voices / pass-p0 / p01.
      const legacyReceipt = (passName: string) => ({
        run: 'r1', head: 'a'.repeat(40), head_tree: TREE_2,
        review_loop: {
          mode: 'legacy-unique-proof', passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0,
          scope: 'frozen', ledgers_read: 1, unbound: 0,
          proof: { run: 'r1', head: 'a'.repeat(40), tree: TREE_2, merge_base: 'b'.repeat(40), since: SINCE, pass: passName, digest: 'c'.repeat(64) },
        },
      });
      expect(receiptReviewProblem(legacyReceipt('pass-p1'))).toBeUndefined();
      expect(receiptReviewProblem(legacyReceipt('pass-p1-voices'))).toBe('REVIEW_EVIDENCE_AMBIGUOUS');
      expect(receiptReviewProblem(legacyReceipt('pass-p0'))).toBe('REVIEW_EVIDENCE_AMBIGUOUS');
      expect(receiptReviewProblem(legacyReceipt('p01'))).toBe('REVIEW_EVIDENCE_AMBIGUOUS');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('symlink alias, cross-slot voices, malformed pass dirs, and earlier-pass collisions preserve blocked reviews in evaluateRunStages', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pass-dir-hardening-'));
    try {
      const blockedP1 = writePassLedger(root, 'p1', TREE_1, [{ reader: 'specialist-batched', role: 'specialist-batched', blocked: true }]);
      const cleanPassP1 = writePassLedger(root, 'pass-p1', TREE_1, [{ reader: 'specialist-batched', role: 'specialist-batched' }]);
      fs.mkdirSync(path.join(root, 'alias'), { recursive: true });
      const aliasToP1 = path.join(root, 'alias', 'review-ledger.jsonl');
      fs.symlinkSync(blockedP1, aliasToP1);
      const aliasDup = evaluateRunStages({ ledgers: [aliasToP1, blockedP1, cleanPassP1], currentTree: `${TREE_1} ${WORK}`, workdirClean: true });
      expect(aliasDup?.review_complete).toBe(false);
      expect(aliasDup?.incomplete.some(s => s.reason === 'duplicate_pass_dir' && s.owner === 'owner')).toBe(true);

      // Earlier-pass collision beneath clean p2 still fails closed with owner='owner'.
      const cleanP2 = writePassLedger(root, 'p2', TREE_1, [{ reader: 'specialist-batched', role: 'specialist-batched' }]);
      const beneathP2 = evaluateRunStages({ ledgers: [blockedP1, cleanPassP1, cleanP2], currentTree: `${TREE_1} ${WORK}`, workdirClean: true });
      expect(beneathP2?.review_complete).toBe(false);
      expect(beneathP2?.incomplete.some(s => s.reason === 'duplicate_pass_dir' && s.owner === 'owner')).toBe(true);

      // Newer clean episode in pass-p1-voices, p01, or retry never overwrites a blocked p1 reader (in either order).
      const cleanVoicesSameReader = writePassLedger(root, 'pass-p1-voices', TREE_1, [{ reader: 'specialist-batched', role: 'specialist-batched' }]);
      const cleanP01 = writePassLedger(root, 'p01', TREE_1, [{ reader: 'specialist-batched', role: 'specialist-batched' }]);
      const cleanRetry = writePassLedger(root, 'retry', TREE_1, [{ reader: 'specialist-batched', role: 'specialist-batched' }]);
      for (const pair of [
        [blockedP1, cleanVoicesSameReader],
        [cleanVoicesSameReader, blockedP1],
        [blockedP1, cleanP01],
        [blockedP1, cleanRetry],
        [cleanRetry, blockedP1],
      ]) {
        const rep = evaluateRunStages({ ledgers: pair, currentTree: `${TREE_1} ${WORK}`, workdirClean: true });
        expect(rep?.review_complete).toBe(false);
        expect(rep?.incomplete.some(s => s.owner === 'owner')).toBe(true);
      }

      // Duplicate non-blocked voices dirs (p1-voices + pass-p1-voices) fail closed with owner='lane'.
      const v1 = writePassLedger(root, 'p1-voices', TREE_1, [{ reader: 'outside-voice', role: 'outside-voice' }]);
      const vPass1 = writePassLedger(root, 'pass-p2-voices', TREE_1, [{ reader: 'outside-voice', role: 'outside-voice' }]);
      const vP2 = writePassLedger(root, 'p2-voices', TREE_1, [{ reader: 'outside-voice', role: 'outside-voice' }]);
      const dupVoices = evaluateRunStages({ ledgers: [v1, vP2, vPass1], currentTree: `${TREE_1} ${WORK}`, workdirClean: true });
      expect(dupVoices?.review_complete).toBe(false);
      expect(dupVoices?.incomplete.some(s => s.reason === 'duplicate_pass_dir' && s.owner === 'lane' && s.lane === 'voices')).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
