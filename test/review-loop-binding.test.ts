/**
 * GST-1168: the receipt's review counts bind by finding id. Each case is a shape a real /ship run produced
 * (GBEV-3 gbrain-evals#310, GEVA-223 gstack-evals#174, #3906 at 9417c7d, #3892/#3903/#3911); before the fix
 * the summary paired rows and ledgers by path:line only and dropped rows it could not place without a word.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promptHash } from '../lib/review-brief-check';
import { evaluateReviewRun } from '../lib/review-eligibility';
import { bindReview } from '../lib/review-evidence';
import { appendEvent, collect, recordJudgment, recordSent, verify, type LedgerBlocker } from '../lib/review-ledger';
import { bareLedgerIdMatchesPassDir, parsePassDir, parsePassQualifiedLedgerId, rowFindingMatchesOpenId } from '../lib/review-ledger-id';
import { writeManifest, type Manifest, type PassReader } from '../lib/review-pass';
import { parseFixTrailers, reviewLoopLine, summarizeReviewLoop, voidedLedgerIndices, type LedgerPass } from '../lib/review-scope';
import { evaluateRunStages, type StageTreeCarryChecker } from '../lib/review-stages';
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

describe('pass-pN and pass-pN-voices pass-directory matching across stages, scope, and eligibility', () => {
  // Value: protects=unified positive pass-directory parsing across review stage discovery,
  //   review-scope binding/voiding, and evaluateReviewRun tree/row/duplicate-slot enforcement;
  //   fails_when=pass-p1/pass-p2 leak past newer passes, pass-pN fails to pair with pass-pN-voices
  //   or carry pass_from_tree, non-pass dirs are dropped, p1+pass-p1 splices a blocked stage, or
  //   unlogged/tampered pass-pN bypasses evaluateReviewRun; why_new=adds canonical PASS_DIR_RE +
  //   parsePassDir support across lib/review-ledger-id.ts, lib/review-stages.ts,
  //   lib/review-scope.ts, and lib/review-eligibility.ts; seam=lib/review-stages.ts,
  //   lib/review-scope.ts, lib/review-eligibility.ts, lib/review-ledger-id.ts;
  //   no_claim=live subagent execution (tested with deterministic pass-manifest/ledger fixtures).
  const passDirTmps: string[] = [];
  afterEach(() => {
    for (const d of passDirTmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  const SAMPLE_REPO = path.resolve(fs.realpathSync(os.tmpdir()), 'gstack-pass-dir-sample-repo');
  const SHA_1 = '1'.repeat(40);
  const SHA_2 = '2'.repeat(40);
  const SHA_3 = '3'.repeat(40);
  const TREE_1 = `${SHA_1} ${SAMPLE_REPO}`;
  const TREE_2 = `${SHA_2} ${SAMPLE_REPO}`;
  const TREE_3 = `${SHA_3} ${SAMPLE_REPO}`;

  interface ReaderFixtureSpec {
    reader: string;
    role: NonNullable<PassReader['role']>;
    stage: 'specialists' | 'red-team' | 'voices';
    tree: string;
    complete?: boolean;
    blockedReason?: string;
    tamperReportedTree?: string;
  }

  function cleanStageReply(role: string, tree: string): string {
    const header = `REVIEWED_TREE: ${tree}\nREVIEW_VERDICT: blocking=0`;
    if (role === 'adversarial-native' || role === 'outside-voice') {
      return `${header}\n\nNo defects found in the branch diff.\n\nRecommendation: Ship as-is.`;
    }
    return `${header}\n\nNO FINDINGS`;
  }

  function mkRunRoot(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-pass-dir-'));
    passDirTmps.push(root);
    return root;
  }

  function createPassDirFixture(
    root: string,
    dirName: string,
    readers: readonly ReaderFixtureSpec[],
  ): { dir: string; ledger: string } {
    const dir = path.join(root, dirName);
    fs.mkdirSync(path.join(dir, 'briefs'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'out'), { recursive: true });
    const ledger = path.join(dir, 'review-ledger.jsonl');
    const merged = path.join(dir, 'merged.jsonl');
    const manifestFile = path.join(dir, 'pass-manifest.json');

    const manifestReaders: PassReader[] = readers.map(spec => ({
      reader: spec.reader,
      stage: spec.stage,
      title: `ship ${dirName} ${spec.reader}`,
      state: spec.complete === false || spec.blockedReason ? 'rendered' : 'collected',
      role: spec.role,
      ...(spec.reader.includes('/') ? { name: spec.reader.split('/')[1] } : {}),
    }));

    const manifest: Manifest = {
      version: 1,
      pass: dirName,
      out: dir,
      ledger,
      merged,
      base: 'main',
      diff_base: 'c'.repeat(40),
      stack: 'node',
      test_fw: 'bun',
      learnings: null,
      checklist_root: dir,
      next: 'voices',
      plan_lines: ['REVIEW_CLASS: code', 'REVIEW_DEPTH: full reasons=runtime=25'],
      readers: manifestReaders,
    };
    writeManifest(manifestFile, manifest);

    let anyCollected = false;
    for (const spec of readers) {
      const safeName = spec.reader.replace(/[^a-z0-9_-]+/gi, '_');
      const briefFile = path.join(dir, 'briefs', `${safeName}.md`);
      const briefBody = `Review brief for ${spec.reader} in ${dirName} on ${spec.tree}\n`;
      fs.writeFileSync(briefFile, briefBody);
      const briefSha = promptHash(briefBody);
      appendEvent(ledger, {
        event: 'rendered',
        reader: spec.reader,
        role: spec.role,
        name: spec.reader.includes('/') ? spec.reader.split('/')[1] : null,
        file: briefFile,
        sha256: briefSha,
        bytes: Buffer.byteLength(briefBody),
        pass: dirName,
        stage: spec.stage,
        workdir: SAMPLE_REPO,
        tree: spec.tree,
        verdict: 1,
      });

      if (spec.blockedReason) {
        appendEvent(ledger, {
          event: 'blocked',
          kind: 'pre_dispatch_incompatible',
          reader: spec.reader,
          role: spec.role,
          pass: dirName,
          brief_sha: briefSha,
          reason: spec.blockedReason,
          next_action: 'escalate_to_owner_for_brief_or_scope_repair',
        });
        continue;
      }

      if (spec.complete !== false) {
        const sent = recordSent(ledger, spec.reader, briefBody);
        expect(sent.ok).toBe(true);
        const reply = cleanStageReply(spec.role, spec.tree);
        const outFile = path.join(dir, 'out', `${safeName}.txt`);
        fs.writeFileSync(outFile, reply);
        const reported = spec.tamperReportedTree ?? spec.tree;
        const collected = collect(
          ledger,
          spec.reader,
          reply,
          merged,
          outFile,
          undefined,
          { ok: true, expected: spec.tree, reported, moved: false },
          true,
          spec.role === 'outside-voice'
            ? { model: 'anthropic/claude-opus-5-5', family: 'anthropic', provider: 'host-subagent', native_model: 'google/gemini-4-neon', native_family: 'google' }
            : undefined,
        );
        expect(collected.review).toBe(true);
        anyCollected = true;
      }
    }

    if (anyCollected) {
      const judgedFile = path.join(dir, 'judged.jsonl');
      fs.writeFileSync(judgedFile, '');
      const judged = recordJudgment(ledger, [], [], judgedFile, merged);
      expect(judged.ok).toBe(true);
    }

    return { dir, ledger };
  }

  test('parsePassDir accepts positive pN/pass-pN with optional -voices and rejects zero, leading zeros, and non-pass names', () => {
    expect(parsePassDir('p1')).toEqual({ pass: 1, voices: false });
    expect(parsePassDir('pass-p1')).toEqual({ pass: 1, voices: false });
    expect(parsePassDir('p12-voices')).toEqual({ pass: 12, voices: true });
    expect(parsePassDir('pass-p12-voices')).toEqual({ pass: 12, voices: true });
    for (const bad of ['p0', 'pass-p0', 'p0-voices', 'pass-p0-voices', 'p01', 'pass-p02', 'pass-p02-voices', 'pass-1', 'pass-p', 'pass-p1-extra', 'myp1', 'targeted', 'custom-review']) {
      expect(parsePassDir(bad), bad).toBeNull();
    }
  });

  test('newer p3 supersedes older pass-p1/pass-p2 (and pass-p3 supersedes older p1/p2-voices)', () => {
    const root = mkRunRoot();
    const passP1 = createPassDirFixture(root, 'pass-p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_1 },
      { reader: 'red-team', role: 'red-team', stage: 'red-team', tree: TREE_1 },
    ]);
    const passP1Voices = createPassDirFixture(root, 'pass-p1-voices', [
      { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: TREE_1 },
      { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', tree: TREE_1 },
    ]);
    const passP2 = createPassDirFixture(root, 'pass-p2', [
      { reader: 'specialist/correctness', role: 'specialist', stage: 'specialists', tree: TREE_2 },
    ]);
    const passP2Voices = createPassDirFixture(root, 'pass-p2-voices', [
      { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: TREE_2 },
    ]);
    const p3 = createPassDirFixture(root, 'p3', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_3 },
    ]);
    const p3Voices = createPassDirFixture(root, 'p3-voices', [
      { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: TREE_3 },
      { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', tree: TREE_3 },
    ]);

    const report = evaluateRunStages({
      ledgers: [passP1.ledger, passP1Voices.ledger, passP2.ledger, passP2Voices.ledger, p3.ledger, p3Voices.ledger],
      currentTree: TREE_3,
      workdirClean: true,
    });
    expect(report).not.toBeNull();
    expect(report!.review_complete).toBe(true);
    expect(report!.stale).toEqual([]);
    expect(report!.incomplete).toEqual([]);
    expect(report!.bound.map(s => s.reader).sort()).toEqual(['adversarial-native', 'outside-voice', 'specialist-batched']);
    expect(report!.bound.every(s => s.tree === TREE_3)).toBe(true);

    // Reverse direction: pass-p3 + pass-p3-voices supersede p1 + p2-voices.
    const rootRev = mkRunRoot();
    const p1 = createPassDirFixture(rootRev, 'p1', [
      { reader: 'specialist/testing', role: 'specialist', stage: 'specialists', tree: TREE_1 },
    ]);
    const p2Voices = createPassDirFixture(rootRev, 'p2-voices', [
      { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', tree: TREE_2 },
    ]);
    const passP3 = createPassDirFixture(rootRev, 'pass-p3', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_3 },
    ]);
    const passP3Voices = createPassDirFixture(rootRev, 'pass-p3-voices', [
      { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: TREE_3 },
    ]);
    const revReport = evaluateRunStages({
      ledgers: [p1.ledger, p2Voices.ledger, passP3.ledger, passP3Voices.ledger],
      currentTree: TREE_3,
      workdirClean: true,
    });
    expect(revReport!.review_complete).toBe(true);
    expect(revReport!.stale).toEqual([]);
    expect(revReport!.bound.map(s => s.reader).sort()).toEqual(['adversarial-native', 'specialist-batched']);
  });

  test('pass-pN pairs with pass-pN-voices (and pN-voices), preserves incomplete voice gating, and compares numerically', () => {
    const root = mkRunRoot();
    const oldP1 = createPassDirFixture(root, 'pass-p1', [
      { reader: 'red-team', role: 'red-team', stage: 'red-team', tree: TREE_1 },
    ]);
    const passP2 = createPassDirFixture(root, 'pass-p2', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_2 },
    ]);
    const passP2VoicesIncomplete = createPassDirFixture(root, 'pass-p2-voices', [
      { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: TREE_2 },
      { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', tree: TREE_2, complete: false },
    ]);
    const incReport = evaluateRunStages({
      ledgers: [oldP1.ledger, passP2.ledger, passP2VoicesIncomplete.ledger],
      currentTree: TREE_2,
      workdirClean: true,
    });
    expect(incReport!.review_complete).toBe(false);
    expect(incReport!.stale).toEqual([]);
    expect(incReport!.incomplete.map(s => s.reader)).toEqual(['outside-voice']);
    expect(incReport!.bound.map(s => s.reader).sort()).toEqual(['adversarial-native', 'specialist-batched']);

    // Mixed pass-p2 + p2-voices occupy distinct (pass, voices) slots and group cleanly.
    const rootMixed = mkRunRoot();
    const mP1 = createPassDirFixture(rootMixed, 'pass-p1', [
      { reader: 'red-team', role: 'red-team', stage: 'red-team', tree: TREE_1 },
    ]);
    const mP2 = createPassDirFixture(rootMixed, 'pass-p2', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_2 },
    ]);
    const mP2Voices = createPassDirFixture(rootMixed, 'p2-voices', [
      { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: TREE_2 },
    ]);
    const mixedReport = evaluateRunStages({
      ledgers: [mP1.ledger, mP2.ledger, mP2Voices.ledger],
      currentTree: TREE_2,
      workdirClean: true,
    });
    expect(mixedReport!.review_complete).toBe(true);
    expect(mixedReport!.bound.map(s => s.reader).sort()).toEqual(['adversarial-native', 'specialist-batched']);

    // Numeric ordering: pass-p10 supersedes pass-p9, while renderless pass-p11 is ignored.
    const rootNum = mkRunRoot();
    const passP9 = createPassDirFixture(rootNum, 'pass-p9', [
      { reader: 'specialist/correctness', role: 'specialist', stage: 'specialists', tree: TREE_1 },
    ]);
    const passP10 = createPassDirFixture(rootNum, 'pass-p10', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_2 },
    ]);
    const passP10Voices = createPassDirFixture(rootNum, 'pass-p10-voices', [
      { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: TREE_2 },
    ]);
    const emptyP11Dir = path.join(rootNum, 'pass-p11');
    fs.mkdirSync(emptyP11Dir, { recursive: true });
    const emptyP11Ledger = path.join(emptyP11Dir, 'review-ledger.jsonl');
    appendEvent(emptyP11Ledger, { event: 'program', detail: 'no rendered brief yet' });
    const numReport = evaluateRunStages({
      ledgers: [passP9.ledger, passP10.ledger, passP10Voices.ledger, emptyP11Ledger],
      currentTree: TREE_2,
      workdirClean: true,
    });
    expect(numReport!.review_complete).toBe(true);
    expect(numReport!.stale).toEqual([]);
    expect(numReport!.bound.map(s => s.reader).sort()).toEqual(['adversarial-native', 'specialist-batched']);
  });

  test('non-pass directories and zero/leading-zero/near-miss names stay active and never supersede valid passes', () => {
    const root = mkRunRoot();
    const oldPass = createPassDirFixture(root, 'pass-p1', [
      { reader: 'red-team', role: 'red-team', stage: 'red-team', tree: TREE_1 },
    ]);
    const activePass = createPassDirFixture(root, 'p3', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_3 },
    ]);
    const targeted = createPassDirFixture(root, 'targeted', [
      { reader: 'targeted/auth', role: 'targeted', stage: 'voices', tree: TREE_3 },
    ]);
    const nearMissExtra = createPassDirFixture(root, 'pass-p1-extra', [
      { reader: 'specialist/data', role: 'specialist', stage: 'specialists', tree: TREE_3 },
    ]);
    const nearMissZero = createPassDirFixture(root, 'pass-p0', [
      { reader: 'specialist/perf', role: 'specialist', stage: 'specialists', tree: TREE_3 },
    ]);
    const nearMissLeadZero = createPassDirFixture(root, 'pass-p02', [
      { reader: 'specialist/docs', role: 'specialist', stage: 'specialists', tree: TREE_3 },
    ]);
    const nearMissPrefix = createPassDirFixture(root, 'myp1', [
      { reader: 'specialist/testing', role: 'specialist', stage: 'specialists', tree: TREE_3 },
    ]);

    const boundReport = evaluateRunStages({
      ledgers: [oldPass.ledger, activePass.ledger, targeted.ledger, nearMissExtra.ledger, nearMissZero.ledger, nearMissLeadZero.ledger, nearMissPrefix.ledger],
      currentTree: TREE_3,
      workdirClean: true,
    });
    expect(boundReport!.review_complete).toBe(true);
    expect(boundReport!.stale).toEqual([]);
    expect(boundReport!.bound.map(s => s.reader).sort()).toEqual([
      'specialist-batched',
      'specialist/data',
      'specialist/docs',
      'specialist/perf',
      'specialist/testing',
      'targeted/auth',
    ]);

    // Negative control 1: leading-zero pass-p02 cannot supersede or overwrite incomplete red-team in p1.
    const rootNeg = mkRunRoot();
    const incompleteP1 = createPassDirFixture(rootNeg, 'p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_3 },
      { reader: 'red-team', role: 'red-team', stage: 'red-team', tree: TREE_3, complete: false },
    ]);
    const fakePassP02 = createPassDirFixture(rootNeg, 'pass-p02', [
      { reader: 'red-team', role: 'red-team', stage: 'red-team', tree: TREE_3 },
    ]);
    const spliceNeg = evaluateRunStages({
      ledgers: [incompleteP1.ledger, fakePassP02.ledger],
      currentTree: TREE_3,
      workdirClean: true,
    });
    expect(spliceNeg!.review_complete).toBe(false);
    expect(spliceNeg!.bound.map(s => s.reader)).toEqual(['specialist-batched']);
    expect(spliceNeg!.incomplete.some(s => s.reader === 'red-team' && s.reason === 'duplicate_reader_ledger')).toBe(true);

    // Negative control 2: stale non-pass dirs stay active and fail closed as stale.
    const rootStale = mkRunRoot();
    const cleanP1 = createPassDirFixture(rootStale, 'p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_3 },
    ]);
    const staleCustom = createPassDirFixture(rootStale, 'custom-review', [
      { reader: 'targeted/security', role: 'targeted', stage: 'voices', tree: TREE_1 },
    ]);
    const staleReport = evaluateRunStages({
      ledgers: [cleanP1.ledger, staleCustom.ledger],
      currentTree: TREE_3,
      workdirClean: true,
    });
    expect(staleReport!.review_complete).toBe(false);
    expect(staleReport!.stale.map(s => s.reader)).toEqual(['targeted/security']);
  });

  test('isPassDir classifies pass-pN and pass-pN-voices for carry pass_from_tree attribution while excluding non-pass directories', () => {
    const allowCarry: StageTreeCarryChecker = ({ recordedTree, expectedTree }) =>
      recordedTree === expectedTree ? { ok: true, mode: 'exact' } : { ok: true, mode: 'base_merge' };

    for (const passDir of ['pass-p2', 'pass-p2-voices'] as const) {
      const root = mkRunRoot();
      const carriedPass = createPassDirFixture(root, passDir, [
        { reader: passDir.endsWith('-voices') ? 'adversarial-native' : 'specialist-batched', role: passDir.endsWith('-voices') ? 'adversarial-native' : 'specialist-batched', stage: passDir.endsWith('-voices') ? 'voices' : 'specialists', tree: TREE_1 },
      ]);
      const exactTargeted = createPassDirFixture(root, 'targeted', [
        { reader: 'targeted/auth', role: 'targeted', stage: 'voices', tree: TREE_2 },
      ]);
      const rep = evaluateRunStages({
        ledgers: [carriedPass.ledger, exactTargeted.ledger],
        currentTree: TREE_2,
        workdirClean: true,
        carryCheck: allowCarry,
        base: 'main',
      });
      expect(rep!.review_complete).toBe(true);
      expect(rep!.carried, passDir).toEqual({ from_tree: TREE_1, mode: 'base_merge', pass_from_tree: TREE_1 });
    }

    // Reverse: exact pass-p2 with carried targeted/ omits pass_from_tree.
    const rootRev = mkRunRoot();
    const exactPassP2 = createPassDirFixture(rootRev, 'pass-p2', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_2 },
    ]);
    const carriedTargeted = createPassDirFixture(rootRev, 'targeted', [
      { reader: 'targeted/auth', role: 'targeted', stage: 'voices', tree: TREE_1 },
    ]);
    const revRep = evaluateRunStages({
      ledgers: [exactPassP2.ledger, carriedTargeted.ledger],
      currentTree: TREE_2,
      workdirClean: true,
      carryCheck: allowCarry,
      base: 'main',
    });
    expect(revRep!.review_complete).toBe(true);
    expect(revRep!.carried).toEqual({ from_tree: TREE_1, mode: 'base_merge' });
    expect(revRep!.carried?.pass_from_tree).toBeUndefined();
  });

  test('duplicate (pass, voices) directories (p1 + pass-p1 or p1-voices + pass-p1-voices) fail closed instead of splicing blocked stages', () => {
    const root = mkRunRoot();
    const p1Blocked = createPassDirFixture(root, 'p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_1 },
      { reader: 'red-team', role: 'red-team', stage: 'red-team', tree: TREE_1, blockedReason: 'brief incompatible' },
    ]);
    const passP1Splice = createPassDirFixture(root, 'pass-p1', [
      { reader: 'red-team', role: 'red-team', stage: 'red-team', tree: TREE_1 },
    ]);
    const spliceReport = evaluateRunStages({
      ledgers: [p1Blocked.ledger, passP1Splice.ledger],
      currentTree: TREE_1,
      workdirClean: true,
    });
    expect(spliceReport!.review_complete).toBe(false);
    expect(spliceReport!.bound).toEqual([]);
    expect(spliceReport!.incomplete.some(s => s.reader === 'red-team' && s.reason === 'pre_dispatch_incompatible' && s.owner === 'owner')).toBe(true);
    const dupStage = spliceReport!.incomplete.find(s => s.reason === 'duplicate_pass_dir' && s.reader === 'pass-dir/p1');
    expect(dupStage?.owner).toBe('owner');
    expect(dupStage?.action).not.toContain('remove duplicate');

    // Stale tree or dirty working tree in colliding directories preserves stale status instead of masking it.
    const rootStaleDup = mkRunRoot();
    const p1Old = createPassDirFixture(rootStaleDup, 'p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_1 },
    ]);
    const passP1Cur = createPassDirFixture(rootStaleDup, 'pass-p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_2 },
    ]);
    const staleDup = evaluateRunStages({
      ledgers: [p1Old.ledger, passP1Cur.ledger],
      currentTree: TREE_2,
      workdirClean: true,
    });
    expect(staleDup!.review_complete).toBe(false);
    expect(staleDup!.stale.length).toBeGreaterThan(0);

    // Two distinct ledger files inside the same pass directory (p1/blocked.jsonl + p1/clean.jsonl) collide and fail closed,
    // while passing the exact same canonical ledger file twice deduplicates cleanly.
    const rootSameDir = mkRunRoot();
    const samePrimary = createPassDirFixture(rootSameDir, 'p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_1 },
      { reader: 'red-team', role: 'red-team', stage: 'red-team', tree: TREE_1, blockedReason: 'brief incompatible' },
    ]);
    const secondLedger = path.join(path.dirname(samePrimary.ledger), 'clean.jsonl');
    const cleanPrompt = path.join(path.dirname(samePrimary.ledger), 'clean-red-team.md');
    const cleanPromptText = '# clean prompt\n';
    fs.writeFileSync(cleanPrompt, cleanPromptText);
    const cleanSha = promptHash(cleanPromptText);
    appendEvent(secondLedger, { event: 'rendered', reader: 'red-team', role: 'red-team', stage: 'red-team', pass: 'p1', tree: TREE_1, sha256: cleanSha, file: cleanPrompt });
    recordSent(secondLedger, 'red-team', cleanPromptText);
    const cleanMerged = path.join(path.dirname(samePrimary.ledger), 'clean-merged.jsonl');
    fs.writeFileSync(cleanMerged, '');
    const cleanOut = path.join(path.dirname(samePrimary.ledger), 'clean-red-team-out.md');
    const cleanText = `REVIEWED_TREE: ${TREE_1}\nREVIEW_VERDICT: blocking=0\n\nNO FINDINGS\n`;
    fs.writeFileSync(cleanOut, cleanText);
    collect(secondLedger, 'red-team', cleanText, cleanMerged, cleanOut);
    const cleanJudged = path.join(path.dirname(samePrimary.ledger), 'clean-judged.jsonl');
    fs.writeFileSync(cleanJudged, '');
    recordJudgment(secondLedger, [], [], cleanJudged, cleanMerged);
    expect(verify(secondLedger).clean).toBe(true);
    const sameDirReport = evaluateRunStages({
      ledgers: [samePrimary.ledger, secondLedger],
      currentTree: TREE_1,
      workdirClean: true,
    });
    expect(sameDirReport!.review_complete).toBe(false);
    expect(sameDirReport!.bound).toEqual([]);
    expect(sameDirReport!.incomplete.some(s => s.reason === 'duplicate_pass_dir' && s.owner === 'owner')).toBe(true);
    expect(sameDirReport!.incomplete.some(s => s.reader === 'red-team' && s.reason === 'pre_dispatch_incompatible' && s.owner === 'owner')).toBe(true);

    // Same canonical ledger file passed twice deduplicates cleanly.
    const rootDedup = mkRunRoot();
    const dedupP1 = createPassDirFixture(rootDedup, 'p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_1 },
    ]);
    const dedupReport = evaluateRunStages({
      ledgers: [dedupP1.ledger, dedupP1.ledger],
      currentTree: TREE_1,
      workdirClean: true,
    });
    expect(dedupReport!.review_complete).toBe(true);
    expect(dedupReport!.bound.map(s => s.reader)).toEqual(['specialist-batched']);

    // Unrendered manifest-bearing pass-p1 alongside rendered p1 still collides instead of being dropped.
    const rootManifestDup = mkRunRoot();
    const renderedP1 = createPassDirFixture(rootManifestDup, 'p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_1 },
    ]);
    const unrenderedPassP1Dir = path.join(rootManifestDup, 'pass-p1');
    fs.mkdirSync(unrenderedPassP1Dir, { recursive: true });
    const unrenderedLedger = path.join(unrenderedPassP1Dir, 'review-ledger.jsonl');
    fs.writeFileSync(unrenderedLedger, '');
    writeManifest(path.join(unrenderedPassP1Dir, 'pass-manifest.json'), {
      version: 1, pass: 'pass-p1', out: unrenderedPassP1Dir, base: 'main',
      diff_base: 'c'.repeat(40), stack: 'node', test_fw: 'bun', learnings: null, checklist_root: unrenderedPassP1Dir, next: 'voices', plan_lines: [],
      ledger: unrenderedLedger, merged: path.join(unrenderedPassP1Dir, 'merged.jsonl'),
      readers: [{ reader: 'red-team', role: 'red-team', stage: 'red-team', title: 'Red-team', file: path.join(unrenderedPassP1Dir, 'red-team.md'), sha256: 'a'.repeat(64), bytes: 10, state: 'rendered' }],
    });
    const manifestDupReport = evaluateRunStages({
      ledgers: [renderedP1.ledger, unrenderedLedger],
      currentTree: TREE_1,
      workdirClean: true,
    });
    expect(manifestDupReport!.review_complete).toBe(false);
    expect(manifestDupReport!.incomplete.some(s => s.reason === 'duplicate_pass_dir')).toBe(true);

    // Non-voice reader in -voices directory or cross-directory splicing into blocked red-team fails closed.
    const rootVoiceBad = mkRunRoot();
    const blockedP1 = createPassDirFixture(rootVoiceBad, 'p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_1 },
      { reader: 'red-team', role: 'red-team', stage: 'red-team', tree: TREE_1, blockedReason: 'brief incompatible' },
    ]);
    const voiceRedTeam = createPassDirFixture(rootVoiceBad, 'p1-voices', [
      { reader: 'red-team', role: 'red-team', stage: 'red-team', tree: TREE_1 },
    ]);
    const crossVoiceSplice = evaluateRunStages({
      ledgers: [blockedP1.ledger, voiceRedTeam.ledger],
      currentTree: TREE_1,
      workdirClean: true,
    });
    expect(crossVoiceSplice!.review_complete).toBe(false);
    expect(crossVoiceSplice!.bound.map(s => s.reader)).toEqual(['specialist-batched']);
    expect(crossVoiceSplice!.incomplete.some(s => s.reader === 'red-team' && s.owner === 'owner')).toBe(true);

    const soloVoiceBad = evaluateRunStages({
      ledgers: [voiceRedTeam.ledger],
      currentTree: TREE_1,
      workdirClean: true,
    });
    expect(soloVoiceBad!.review_complete).toBe(false);
    expect(soloVoiceBad!.incomplete.some(s => s.reader === 'red-team' && s.reason === 'unexpected_reader_in_voices_dir')).toBe(true);

    // Orphan higher pass-p2-voices never supersedes blocked p1, while legitimate targetedOnly pass-p2 keeps p1 active.
    const rootOrphan = mkRunRoot();
    const p1ForOrphan = createPassDirFixture(rootOrphan, 'p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_1 },
      { reader: 'red-team', role: 'red-team', stage: 'red-team', tree: TREE_1, blockedReason: 'brief incompatible' },
    ]);
    const orphanVoices = createPassDirFixture(rootOrphan, 'pass-p2-voices', [
      { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: TREE_1 },
    ]);
    const orphanReport = evaluateRunStages({
      ledgers: [p1ForOrphan.ledger, orphanVoices.ledger],
      currentTree: TREE_1,
      workdirClean: true,
    });
    expect(orphanReport!.review_complete).toBe(false);
    expect(orphanReport!.incomplete.some(s => s.reader === 'red-team' && s.owner === 'owner')).toBe(true);
    expect(orphanReport!.incomplete.some(s => s.reason === 'orphan_voices_dir' && s.reader === 'pass-dir/pass-p2-voices')).toBe(true);

    // Even when a pass-p2 targetedOnly ledger coexists with orphan pass-p2-voices, pass-p2-voices stays orphan-only (never bound).
    const orphanWithTargeted = createPassDirFixture(rootOrphan, 'pass-p2', [
      { reader: 'targeted/auth', role: 'targeted', stage: 'voices', tree: TREE_1 },
    ]);
    const orphanTargetedReport = evaluateRunStages({
      ledgers: [p1ForOrphan.ledger, orphanVoices.ledger, orphanWithTargeted.ledger],
      currentTree: TREE_1,
      workdirClean: true,
    });
    expect(orphanTargetedReport!.review_complete).toBe(false);
    expect(orphanTargetedReport!.bound.map(s => s.reader)).not.toContain('adversarial-native');
    expect(orphanTargetedReport!.incomplete.some(s => s.reason === 'orphan_voices_dir' && s.reader === 'pass-dir/pass-p2-voices')).toBe(true);

    const rootTargetedP2 = mkRunRoot();
    const cleanP1ForTargeted = createPassDirFixture(rootTargetedP2, 'p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_1 },
    ]);
    const targetedPassP2 = createPassDirFixture(rootTargetedP2, 'pass-p2', [
      { reader: 'targeted/auth', role: 'targeted', stage: 'voices', tree: TREE_1 },
    ]);
    const targetedP2Report = evaluateRunStages({
      ledgers: [cleanP1ForTargeted.ledger, targetedPassP2.ledger],
      currentTree: TREE_1,
      workdirClean: true,
    });
    expect(targetedP2Report!.review_complete).toBe(true);
    expect(targetedP2Report!.bound.map(s => s.reader).sort()).toEqual(['specialist-batched', 'targeted/auth']);

    // Newer targetedOnly pass-p3 retires older targetedOnly pass-p2 (no false duplicate_reader_ledger),
    // and newer primary pass-p3 retires stale older targetedOnly pass-p2 (no false stale refusal).
    const targetedPassP3 = createPassDirFixture(rootTargetedP2, 'pass-p3', [
      { reader: 'targeted/auth', role: 'targeted', stage: 'voices', tree: TREE_1 },
    ]);
    const supersededTargetedReport = evaluateRunStages({
      ledgers: [cleanP1ForTargeted.ledger, targetedPassP2.ledger, targetedPassP3.ledger],
      currentTree: TREE_1,
      workdirClean: true,
    });
    expect(supersededTargetedReport!.review_complete).toBe(true);
    expect(supersededTargetedReport!.bound.map(s => s.reader).sort()).toEqual(['specialist-batched', 'targeted/auth']);

    const rootTargetedPrimarySupersede = mkRunRoot();
    const oldTargetedP2 = createPassDirFixture(rootTargetedPrimarySupersede, 'pass-p2', [
      { reader: 'targeted/auth', role: 'targeted', stage: 'voices', tree: TREE_1 },
    ]);
    const newerPrimaryP3 = createPassDirFixture(rootTargetedPrimarySupersede, 'pass-p3', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_2 },
    ]);
    const retiredTargetedReport = evaluateRunStages({
      ledgers: [oldTargetedP2.ledger, newerPrimaryP3.ledger],
      currentTree: TREE_2,
      workdirClean: true,
    });
    expect(retiredTargetedReport!.review_complete).toBe(true);
    expect(retiredTargetedReport!.stale).toEqual([]);
    expect(retiredTargetedReport!.bound.map(s => s.reader)).toEqual(['specialist-batched']);

    // Same fail-closed guard for colliding voices directories.
    const rootV = mkRunRoot();
    const v1 = createPassDirFixture(rootV, 'p1-voices', [
      { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: TREE_1 },
    ]);
    const passV1 = createPassDirFixture(rootV, 'pass-p1-voices', [
      { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', tree: TREE_1 },
    ]);
    const voiceSplice = evaluateRunStages({
      ledgers: [v1.ledger, passV1.ledger],
      currentTree: TREE_1,
      workdirClean: true,
    });
    expect(voiceSplice!.review_complete).toBe(false);
    expect(voiceSplice!.incomplete.some(s => s.reason === 'duplicate_pass_dir' && s.reader === 'pass-dir/p1-voices')).toBe(true);
  });

  test('summarizeReviewLoop, bareLedgerIdMatchesPassDir, and evaluateReviewRun enforce pass-pN and pass-pN-voices end-to-end', () => {
    // 1. summarizeReviewLoop flags unlogged pass-p2 and voids abandoned unjudged pass-p1 superseded by p2 (and p1 superseded by pass-p2).
    const unloggedPassP2 = summarizeReviewLoop(
      [row('review', 5, [], { pass: 1, commit: '1111111' })],
      SINCE,
      [[], []],
      [{ ...pass(0, []), name: 'p1', judged: true }, { ...pass(10, []), name: 'pass-p2', judged: true }],
    );
    expect(unloggedPassP2.unbound?.some(u => u.includes('pass 2 (ledger pass-p2)'))).toBe(true);

    const voidedPassP1 = summarizeReviewLoop(
      [row('review', 15, [], { pass: 2, commit: '2222222' })],
      SINCE,
      [[blocker('pass-p1', 'red-team#1', 'src/a.ts:10')], []],
      [{ ...pass(0, ['pass-p1/red-team#1']), name: 'pass-p1', judged: false }, { ...pass(10, []), name: 'p2', judged: true }],
    );
    expect(voidedPassP1.unrecorded).toBeUndefined();
    expect(voidedPassP1.voided?.some(v => v.startsWith('pass pass-p1:'))).toBe(true);

    const voidedP1ByPassP2 = summarizeReviewLoop(
      [row('review', 15, [], { pass: 2, commit: '2222222' })],
      SINCE,
      [[blocker('p1', 'red-team#1', 'src/a.ts:10')], []],
      [{ ...pass(0, ['p1/red-team#1']), name: 'p1', judged: false }, { ...pass(10, []), name: 'pass-p2', judged: true }],
    );
    expect(voidedP1ByPassP2.unrecorded).toBeUndefined();
    expect(voidedP1ByPassP2.voided?.some(v => v.startsWith('pass p1:'))).toBe(true);

    // 2. Legacy bare ledger_id binding and bareLedgerIdMatchesPassDir agree on pass-pN and pass-pN-voices.
    const f = { fingerprint: 'src/a.ts:10:outside-voice', severity: 'CRITICAL', blocking: true, raised_by: 'outside-voice', ledger_id: 'outside-voice#1' };
    const bareBound = summarizeReviewLoop(
      [
        row('review', 1, [], { pass: 1, commit: '1111111' }),
        row('adversarial-review', 12, [{ ...f, action: 'deferred', issue: 7 }], { pass: 1, commit: '1111111' }),
      ],
      SINCE,
      [[], [blocker('pass-p1-voices', 'outside-voice#1', 'src/a.ts:10')]],
      [{ ...pass(0, []), name: 'pass-p1', judged: true }, { ...pass(10, ['pass-p1-voices/outside-voice#1']), name: 'pass-p1-voices', judged: true }],
    );
    expect({ found: bareBound.blocking_found, deferred: bareBound.deferred, open: bareBound.open, unbound: bareBound.unbound, unrecorded: bareBound.unrecorded })
      .toEqual({ found: 1, deferred: 1, open: undefined, unbound: undefined, unrecorded: undefined });

    expect(bareLedgerIdMatchesPassDir('pass-p1', { skill: 'review', pass: 1 })).toBe(true);
    expect(bareLedgerIdMatchesPassDir('pass-p1-voices', { skill: 'adversarial-review', pass: 1 })).toBe(true);
    expect(bareLedgerIdMatchesPassDir('pass-p1-voices', { skill: 'review', pass: 1 })).toBe(true);
    expect(bareLedgerIdMatchesPassDir('pass-p1-voices', { skill: 'review-fix-check', pass: 1 })).toBe(false);
    expect(bareLedgerIdMatchesPassDir('pass-p1', { skill: 'review-fix-check', pass: 1 })).toBe(true);
    expect(bareLedgerIdMatchesPassDir('pass-p0', { skill: 'review', pass: 0 })).toBe(false);
    expect(bareLedgerIdMatchesPassDir('pass-p02', { skill: 'review', pass: 2 })).toBe(false);
    expect(rowFindingMatchesOpenId({ skill: 'adversarial-review', pass: 1 }, f, 'pass-p1-voices/outside-voice#1', f.fingerprint)).toBe(true);

    // 3. evaluateReviewRun enforces row matching, per-event tree/reported_tree binding, and duplicate-slot rejection on pass-pN / pass-pN-voices.
    const root = mkRunRoot();
    const passP2Clean = createPassDirFixture(root, 'pass-p2', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_2 },
    ]);
    const passP2VoicesClean = createPassDirFixture(root, 'pass-p2-voices', [
      { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: TREE_2 },
    ]);
    const baseSummary = {
      passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen' as const,
      review_complete: true, review_tree: TREE_2,
    };
    const loggedPass1Row = row('review', 5, [], { pass: 1, status: 'clean', completed: true, converged: true, tree: SHA_2, wtree: SHA_2, commit_full: 'a'.repeat(40), review_binding: { state: 'verified', started_at: at(5), start_wtree: SHA_2, end_wtree: SHA_2 } });
    const loggedPass2Row = row('review', 15, [], { pass: 2, status: 'clean', completed: true, converged: true, tree: SHA_2, wtree: SHA_2, commit_full: 'b'.repeat(40), review_binding: { state: 'verified', started_at: at(15), start_wtree: SHA_2, end_wtree: SHA_2 } });

    // Clean logged pass-p2 + pass-p2-voices pass strict mode.
    expect(evaluateReviewRun({
      summary: baseSummary, rows: [loggedPass2Row], files: [passP2Clean.ledger, passP2VoicesClean.ledger],
      run: root, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
    })).toEqual({ mode: 'strict' });

    // Unlogged pass-p2 (and pass-p2-voices) alongside logged pass 1 refuses with REVIEW_EVIDENCE_AMBIGUOUS.
    expect(evaluateReviewRun({
      summary: baseSummary, rows: [loggedPass1Row], files: [passP2Clean.ledger],
      run: root, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
    })).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
    expect(evaluateReviewRun({
      summary: baseSummary, rows: [loggedPass1Row], files: [passP2VoicesClean.ledger],
      run: root, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
    })).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });

    // Tampered reported_tree in pass-p2 and wrong-tree event in pass-p2-voices refuse with REVIEW_TREE_MISMATCH.
    const rootBad = mkRunRoot();
    const badReported = createPassDirFixture(rootBad, 'pass-p2', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_2, tamperReportedTree: TREE_1 },
    ]);
    expect(evaluateReviewRun({
      summary: baseSummary, rows: [loggedPass2Row], files: [badReported.ledger],
      run: rootBad, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
    })).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    // Orphan pass-p2-voices beside a primary pass-1 ledger (without primary pass-2) refuses with REVIEW_EVIDENCE_AMBIGUOUS,
    // while a third-tree pass-p2-voices (solo voices-only or paired with primary pass-p2) refuses with REVIEW_TREE_MISMATCH.
    const rootThird = mkRunRoot();
    const primaryPassP1 = createPassDirFixture(rootThird, 'pass-p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_2 },
    ]);
    const primaryPassP2 = createPassDirFixture(rootThird, 'pass-p2', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_2 },
    ]);
    const thirdTreeVoices = createPassDirFixture(rootThird, 'pass-p2-voices', [
      { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: TREE_3 },
    ]);
    expect(evaluateReviewRun({
      summary: baseSummary, rows: [loggedPass1Row, loggedPass2Row], files: [primaryPassP1.ledger, thirdTreeVoices.ledger],
      run: rootThird, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
    })).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
    expect(evaluateReviewRun({
      summary: baseSummary, rows: [loggedPass2Row], files: [thirdTreeVoices.ledger],
      run: rootThird, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
    })).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });
    expect(evaluateReviewRun({
      summary: baseSummary, rows: [loggedPass2Row], files: [primaryPassP2.ledger, thirdTreeVoices.ledger],
      run: rootThird, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
    })).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    // Duplicate non-voided p2 + pass-p2 refuses with REVIEW_EVIDENCE_AMBIGUOUS even when review_complete is undefined (collect-only).
    const p2Dup = createPassDirFixture(root, 'p2', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_2 },
    ]);
    expect(evaluateReviewRun({
      summary: baseSummary, rows: [loggedPass2Row], files: [p2Dup.ledger, passP2Clean.ledger],
      run: root, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
    })).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
    const collectOnlySummary = { passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen' as const };
    expect(evaluateReviewRun({
      summary: collectOnlySummary, rows: [loggedPass2Row], files: [p2Dup.ledger, passP2Clean.ledger],
      run: root, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
    })).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });

    // Two distinct ledger files inside the same pass directory refuse with REVIEW_EVIDENCE_AMBIGUOUS.
    const secondPassP2File = path.join(path.dirname(passP2Clean.ledger), 'alt.jsonl');
    fs.copyFileSync(passP2Clean.ledger, secondPassP2File);
    expect(evaluateReviewRun({
      summary: baseSummary, rows: [loggedPass2Row], files: [passP2Clean.ledger, secondPassP2File],
      run: root, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
    })).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });

    // Voided nested sub/pass-p1 does not exempt a distinct sibling pass-p1 with tampered reported_tree,
    // and legitimate targetedOnly pass-p2 alongside logged pass 1 passes strict mode.
    const rootVoid = mkRunRoot();
    const subPassP1 = createPassDirFixture(path.join(rootVoid, 'sub'), 'pass-p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_2 },
    ]);
    const siblingTampered = createPassDirFixture(rootVoid, 'pass-p1', [
      { reader: 'targeted/auth', role: 'targeted', stage: 'voices', tree: TREE_2, tamperReportedTree: TREE_1 },
    ]);
    const validPassP2 = createPassDirFixture(rootVoid, 'pass-p2', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_2 },
    ]);
    expect(evaluateReviewRun({
      summary: { ...baseSummary, voided: ['pass pass-p1: its ledger was never judged and no review-log row names it (an abandoned pass), so its 1 collected findings are left out'] },
      rows: [loggedPass2Row],
      files: [subPassP1.ledger, siblingTampered.ledger, validPassP2.ledger],
      voidedFiles: [subPassP1.ledger],
      run: rootVoid, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
    })).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    const rootTargetedElig = mkRunRoot();
    const eligP1 = createPassDirFixture(rootTargetedElig, 'p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_2 },
    ]);
    const eligTargetedP2 = createPassDirFixture(rootTargetedElig, 'pass-p2', [
      { reader: 'targeted/auth', role: 'targeted', stage: 'voices', tree: TREE_2 },
    ]);
    expect(evaluateReviewRun({
      summary: baseSummary, rows: [loggedPass1Row], files: [eligP1.ledger, eligTargetedP2.ledger],
      run: rootTargetedElig, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
    })).toEqual({ mode: 'strict' });

    // Earlier-pass voices ledger without a pass-1 primary is refused unless the latest pass has a primary ledger.
    const rootEarlierVoice = mkRunRoot();
    const earlierP1Voices = createPassDirFixture(rootEarlierVoice, 'pass-p1-voices', [
      { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: TREE_2 },
    ]);
    const latestP2Primary = createPassDirFixture(rootEarlierVoice, 'pass-p2', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_2 },
    ]);
    expect(evaluateReviewRun({
      summary: baseSummary, rows: [loggedPass1Row, loggedPass2Row], files: [earlierP1Voices.ledger],
      run: rootEarlierVoice, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
    })).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
    expect(evaluateReviewRun({
      summary: baseSummary, rows: [loggedPass1Row, loggedPass2Row], files: [earlierP1Voices.ledger, latestP2Primary.ledger],
      run: rootEarlierVoice, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
    })).toEqual({ mode: 'strict' });
  });

  test('targeted rechecks supersede completed earlier targeted stages while rejecting blocked, duplicate, rerun, manifest-splice, and mixed-ledger bypasses', () => {
    const ruledCarry: StageTreeCarryChecker = ({ recordedTree, expectedTree, readerRole }) =>
      recordedTree === expectedTree
        ? { ok: true, mode: 'exact' }
        : readerRole === 'targeted'
          ? { ok: false, reason: 'tree_changed' }
          : { ok: true, mode: 'ruled_edits' };

    // 1. Positive: completed pass-p1 (with targeted on TREE_1) + newer targeted/ recheck on TREE_2 succeeds with carried pass_from_tree.
    const rootTargetedRecheck = mkRunRoot();
    const p1WithTargeted = createPassDirFixture(rootTargetedRecheck, 'pass-p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_1 },
      { reader: 'targeted', role: 'targeted', stage: 'voices', tree: TREE_1 },
    ]);
    const freshTargetedDir = createPassDirFixture(rootTargetedRecheck, 'targeted', [
      { reader: 'targeted', role: 'targeted', stage: 'voices', tree: TREE_2 },
    ]);
    const recheckRep = evaluateRunStages({
      ledgers: [p1WithTargeted.ledger, freshTargetedDir.ledger],
      currentTree: TREE_2,
      workdirClean: true,
      carryCheck: ruledCarry,
      base: 'main',
    });
    expect(recheckRep!.review_complete).toBe(true);
    expect(recheckRep!.stale).toEqual([]);
    expect(recheckRep!.incomplete).toEqual([]);
    expect(recheckRep!.bound.map(s => s.reader).sort()).toEqual(['specialist-batched', 'targeted']);
    expect(recheckRep!.carried).toEqual({ from_tree: TREE_1, mode: 'ruled_edits', pass_from_tree: TREE_1 });

    // 2. Positive: pass-p1 + pass-p1-voices (completed targeted on TREE_1) + higher-pass targetedOnly pass-p2 (TREE_2) succeeds and preserves carried pass_from_tree.
    const rootVoicesRecheck = mkRunRoot();
    const p1Core = createPassDirFixture(rootVoicesRecheck, 'pass-p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_1 },
    ]);
    const p1CoreMfPath = path.join(path.dirname(p1Core.ledger), 'pass-manifest.json');
    const p1CoreMf = JSON.parse(fs.readFileSync(p1CoreMfPath, 'utf8')) as Manifest;
    p1CoreMf.readers.push({ reader: 'targeted', stage: 'voices', role: 'targeted', state: 'planned', title: 'ship pass-p1 targeted', effort: 'high' });
    writeManifest(p1CoreMfPath, p1CoreMf);
    const p1VoicesT = createPassDirFixture(rootVoicesRecheck, 'pass-p1-voices', [
      { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: TREE_1 },
      { reader: 'targeted', role: 'targeted', stage: 'voices', tree: TREE_1 },
    ]);
    const p2Targeted = createPassDirFixture(rootVoicesRecheck, 'pass-p2', [
      { reader: 'targeted', role: 'targeted', stage: 'voices', tree: TREE_2 },
    ]);
    const voicesRecheckRep = evaluateRunStages({
      ledgers: [p1Core.ledger, p1VoicesT.ledger, p2Targeted.ledger],
      currentTree: TREE_2,
      workdirClean: true,
      carryCheck: ruledCarry,
      base: 'main',
    });
    expect(voicesRecheckRep!.review_complete).toBe(true);
    expect(voicesRecheckRep!.stale).toEqual([]);
    expect(voicesRecheckRep!.bound.map(s => s.reader).sort()).toEqual(['adversarial-native', 'specialist-batched', 'targeted']);
    expect(voicesRecheckRep!.carried).toEqual({ from_tree: TREE_1, mode: 'ruled_edits', pass_from_tree: TREE_1 });

    // 3. Negative: blocked targeted stage in pass-p1 cannot be hidden by a newer targeted/ recheck.
    const rootBlockedRecheck = mkRunRoot();
    const p1BlockedT = createPassDirFixture(rootBlockedRecheck, 'pass-p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_1 },
      { reader: 'targeted', role: 'targeted', stage: 'voices', tree: TREE_1, blockedReason: 'brief incompatible' },
    ]);
    const tryHideT = createPassDirFixture(rootBlockedRecheck, 'targeted', [
      { reader: 'targeted', role: 'targeted', stage: 'voices', tree: TREE_2 },
    ]);
    const blockedRecheckRep = evaluateRunStages({
      ledgers: [p1BlockedT.ledger, tryHideT.ledger],
      currentTree: TREE_2,
      workdirClean: true,
      carryCheck: ruledCarry,
      base: 'main',
    });
    expect(blockedRecheckRep!.review_complete).toBe(false);
    expect(blockedRecheckRep!.incomplete.some(s => s.reader === 'targeted' && s.reason === 'duplicate_reader_ledger' && s.owner === 'owner')).toBe(true);

    // 4. Negative: same-pass targeted collision (pass-p1 + pass-p1-voices) and two targeted/ rechecks fail closed.
    const rootDupTargeted = mkRunRoot();
    const dupP1 = createPassDirFixture(rootDupTargeted, 'pass-p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_1 },
      { reader: 'targeted', role: 'targeted', stage: 'voices', tree: TREE_1 },
    ]);
    const dupP1V = createPassDirFixture(rootDupTargeted, 'pass-p1-voices', [
      { reader: 'targeted', role: 'targeted', stage: 'voices', tree: TREE_1 },
    ]);
    const samePassDupRep = evaluateRunStages({ ledgers: [dupP1.ledger, dupP1V.ledger], currentTree: TREE_1, workdirClean: true });
    expect(samePassDupRep!.review_complete).toBe(false);
    expect(samePassDupRep!.incomplete.some(s => s.reader === 'targeted' && s.reason === 'duplicate_reader_ledger')).toBe(true);

    const dupTA = createPassDirFixture(rootDupTargeted, 'targeted-a', [{ reader: 'targeted', role: 'targeted', stage: 'voices', tree: TREE_2 }]);
    const dupTB = createPassDirFixture(rootDupTargeted, 'targeted-b', [{ reader: 'targeted', role: 'targeted', stage: 'voices', tree: TREE_2 }]);
    const twoRechecksRep = evaluateRunStages({ ledgers: [dupP1.ledger, dupTA.ledger, dupTB.ledger], currentTree: TREE_2, workdirClean: true, carryCheck: ruledCarry, base: 'main' });
    expect(twoRechecksRep!.review_complete).toBe(false);
    expect(twoRechecksRep!.incomplete.some(s => s.reader === 'targeted' && s.reason === 'duplicate_reader_ledger')).toBe(true);

    // 5. Negative: unrendered targetedOnly pass-p2 manifest cannot silently bind from pass-p1's completed targeted stage,
    // and non-pass splice/ manifest cannot satisfy unrendered specialist-batched in pass-p1.
    const rootManifestScope = mkRunRoot();
    const p1DoneT = createPassDirFixture(rootManifestScope, 'pass-p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_1 },
      { reader: 'targeted', role: 'targeted', stage: 'voices', tree: TREE_1 },
    ]);
    const p2UnrenderedDir = path.join(rootManifestScope, 'pass-p2');
    fs.mkdirSync(p2UnrenderedDir, { recursive: true });
    const p2UnrenderedLedger = path.join(p2UnrenderedDir, 'review-ledger.jsonl');
    fs.writeFileSync(p2UnrenderedLedger, '');
    writeManifest(path.join(p2UnrenderedDir, 'pass-manifest.json'), {
      version: 1, pass: 'pass-p2', out: p2UnrenderedDir, ledger: p2UnrenderedLedger, merged: path.join(p2UnrenderedDir, 'merged.jsonl'),
      base: 'main', diff_base: '0'.repeat(40), stack: 'ts', test_fw: 'bun', learnings: null, checklist_root: p2UnrenderedDir, next: 'targeted',
      plan_lines: [], readers: [{ reader: 'targeted', stage: 'voices', role: 'targeted', state: 'planned', title: 't', effort: 'high' }],
    });
    const unrenderedT2Rep = evaluateRunStages({ ledgers: [p1DoneT.ledger, p2UnrenderedLedger], currentTree: TREE_1, workdirClean: true });
    expect(unrenderedT2Rep!.review_complete).toBe(false);
    expect(unrenderedT2Rep!.incomplete.some(s => s.reader === 'targeted' && s.reason === 'not_rendered')).toBe(true);

    const rootSpliceMf = mkRunRoot();
    const p1UnrenderedDir = path.join(rootSpliceMf, 'pass-p1');
    fs.mkdirSync(p1UnrenderedDir, { recursive: true });
    const p1UnrenderedLedger = path.join(p1UnrenderedDir, 'review-ledger.jsonl');
    fs.writeFileSync(p1UnrenderedLedger, '');
    writeManifest(path.join(p1UnrenderedDir, 'pass-manifest.json'), {
      version: 1, pass: 'pass-p1', out: p1UnrenderedDir, ledger: p1UnrenderedLedger, merged: path.join(p1UnrenderedDir, 'merged.jsonl'),
      base: 'main', diff_base: '0'.repeat(40), stack: 'ts', test_fw: 'bun', learnings: null, checklist_root: p1UnrenderedDir, next: 'full',
      plan_lines: [], readers: [{ reader: 'specialist-batched', stage: 'specialists', role: 'specialist-batched', state: 'planned', title: 's', effort: 'high' }],
    });
    const spliceDir = createPassDirFixture(rootSpliceMf, 'splice', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_1 },
    ]);
    const spliceMfRep = evaluateRunStages({ ledgers: [p1UnrenderedLedger, spliceDir.ledger], currentTree: TREE_1, workdirClean: true });
    expect(spliceMfRep!.review_complete).toBe(false);
    expect(spliceMfRep!.incomplete.some(s => s.reader === 'specialist-batched' && s.reason === 'not_rendered')).toBe(true);

    // 6. Negative: partial pass-p2 planning [specialist-batched, targeted/auth] with only targeted/auth rendered cannot inherit p1's specialist-batched.
    const rootPartialP2 = mkRunRoot();
    const p1Full = createPassDirFixture(rootPartialP2, 'p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_1 },
    ]);
    const p2Partial = createPassDirFixture(rootPartialP2, 'pass-p2', [
      { reader: 'targeted/auth', role: 'targeted', stage: 'voices', tree: TREE_1 },
    ]);
    const p2MfPath = path.join(path.dirname(p2Partial.ledger), 'pass-manifest.json');
    const p2Mf = JSON.parse(fs.readFileSync(p2MfPath, 'utf8')) as Manifest;
    p2Mf.readers.push({ reader: 'specialist-batched', stage: 'specialists', role: 'specialist-batched', state: 'planned', title: 's', effort: 'high' });
    writeManifest(p2MfPath, p2Mf);
    const partialP2Rep = evaluateRunStages({ ledgers: [p1Full.ledger, p2Partial.ledger], currentTree: TREE_1, workdirClean: true });
    expect(partialP2Rep!.review_complete).toBe(false);
    expect(partialP2Rep!.incomplete.some(s => s.reader === 'specialist-batched' && s.reason === 'not_rendered')).toBe(true);

    // 7. Negative: rerun reader red-team#2 enforces duplicate_reader_ledger, voices-dir, and owner-blocked checks on base key red-team.
    const rootRerun = mkRunRoot();
    const spliceRt = createPassDirFixture(rootRerun, 'splice', [
      { reader: 'red-team', role: 'red-team', stage: 'red-team', tree: TREE_1 },
    ]);
    const p1Rerun = createPassDirFixture(rootRerun, 'p1', [
      { reader: 'red-team', role: 'red-team', stage: 'red-team', tree: TREE_1, blockedReason: 'brief incompatible' },
    ]);
    const p1RerunMfPath = path.join(path.dirname(p1Rerun.ledger), 'pass-manifest.json');
    const p1RerunMf = JSON.parse(fs.readFileSync(p1RerunMfPath, 'utf8')) as Manifest;
    p1RerunMf.readers = [
      { reader: 'red-team', stage: 'red-team', role: 'red-team', state: 'collected', quarantined: { at: at(1), file: p1Rerun.ledger }, superseded_by: 'red-team#2', title: 'rt', effort: 'high' },
      { reader: 'red-team#2', stage: 'red-team', role: 'red-team', state: 'planned', attempt: 2, title: 'rt2', effort: 'high' },
    ];
    writeManifest(p1RerunMfPath, p1RerunMf);
    const rerunDupRep = evaluateRunStages({ ledgers: [spliceRt.ledger, p1Rerun.ledger], currentTree: TREE_1, workdirClean: true });
    expect(rerunDupRep!.review_complete).toBe(false);
    expect(rerunDupRep!.incomplete.some(s => s.reader === 'red-team#2' && s.reason === 'duplicate_reader_ledger' && s.owner === 'owner')).toBe(true);

    // 8. Negative: mismatched manifest source preserves stale/blocked status instead of hiding behind lane-resumable not_rendered.
    const rootMismatchStale = mkRunRoot();
    const p1PlanOnlyDir = path.join(rootMismatchStale, 'pass-p1');
    fs.mkdirSync(p1PlanOnlyDir, { recursive: true });
    const p1PlanOnlyLedger = path.join(p1PlanOnlyDir, 'review-ledger.jsonl');
    fs.writeFileSync(p1PlanOnlyLedger, '');
    writeManifest(path.join(p1PlanOnlyDir, 'pass-manifest.json'), {
      version: 1, pass: 'pass-p1', out: p1PlanOnlyDir, ledger: p1PlanOnlyLedger, merged: path.join(p1PlanOnlyDir, 'merged.jsonl'),
      base: 'main', diff_base: '0'.repeat(40), stack: 'ts', test_fw: 'bun', learnings: null, checklist_root: p1PlanOnlyDir, next: 'full',
      plan_lines: [], readers: [{ reader: 'red-team', stage: 'red-team', role: 'red-team', state: 'planned', title: 'rt', effort: 'high' }],
    });
    const staleOther = createPassDirFixture(rootMismatchStale, 'other', [
      { reader: 'red-team', role: 'red-team', stage: 'red-team', tree: TREE_1, blockedReason: 'brief incompatible' },
    ]);
    const mismatchRep = evaluateRunStages({ ledgers: [p1PlanOnlyLedger, staleOther.ledger], currentTree: TREE_2, workdirClean: true });
    expect(mismatchRep!.review_complete).toBe(false);
    expect(mismatchRep!.stale.some(s => s.reader === 'red-team')).toBe(true);
    expect(mismatchRep!.incomplete.some(s => s.reader === 'red-team' && s.owner === 'owner')).toBe(true);

    // 9. Positive & Negative: orphan pass-p3-voices holding only targeted stays orphan-only (never drops pass-p2 targeted),
    // and carried primary pass-p2 + exact targetedOnly pass-p3 preserves carried.pass_from_tree.
    const rootOrphanVoiceT = mkRunRoot();
    const p2CarryPrimary = createPassDirFixture(rootOrphanVoiceT, 'pass-p2', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_1 },
    ]);
    const p3ExactT = createPassDirFixture(rootOrphanVoiceT, 'pass-p3', [
      { reader: 'targeted/auth', role: 'targeted', stage: 'voices', tree: TREE_2 },
    ]);
    const carryT3Rep = evaluateRunStages({
      ledgers: [p2CarryPrimary.ledger, p3ExactT.ledger],
      currentTree: TREE_2,
      workdirClean: true,
      carryCheck: ruledCarry,
      base: 'main',
    });
    expect(carryT3Rep!.review_complete).toBe(true);
    expect(carryT3Rep!.carried).toEqual({ from_tree: TREE_1, mode: 'ruled_edits', pass_from_tree: TREE_1 });

    const p4OrphanVoiceT = createPassDirFixture(rootOrphanVoiceT, 'pass-p4-voices', [
      { reader: 'targeted/auth', role: 'targeted', stage: 'voices', tree: TREE_2 },
    ]);
    const orphanVoiceTRep = evaluateRunStages({
      ledgers: [p2CarryPrimary.ledger, p3ExactT.ledger, p4OrphanVoiceT.ledger],
      currentTree: TREE_2,
      workdirClean: true,
      carryCheck: ruledCarry,
      base: 'main',
    });
    expect(orphanVoiceTRep!.review_complete).toBe(false);
    expect(orphanVoiceTRep!.incomplete.some(s => s.reason === 'orphan_voices_dir' && s.reader === 'pass-dir/pass-p4-voices')).toBe(true);
    expect(orphanVoiceTRep!.bound.some(s => s.reader === 'targeted/auth')).toBe(true);

    // 10. Negative: no-primary fix-check pass with blocked pass-p1 and orphan pass-p2-voices fails closed in both stages and eligibility.
    const rootNoPrimary = mkRunRoot();
    const blockedFcP1 = createPassDirFixture(rootNoPrimary, 'pass-p1', [
      { reader: 'fix-check', role: 'fix-check', stage: 'specialists', tree: TREE_2, blockedReason: 'brief incompatible' },
    ]);
    const orphanV2 = createPassDirFixture(rootNoPrimary, 'pass-p2-voices', [
      { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', tree: TREE_2 },
    ]);
    const noPrimaryStages = evaluateRunStages({ ledgers: [blockedFcP1.ledger, orphanV2.ledger], currentTree: TREE_2, workdirClean: true });
    expect(noPrimaryStages!.review_complete).toBe(false);
    expect(noPrimaryStages!.incomplete.some(s => s.reader === 'fix-check' && s.owner === 'owner')).toBe(true);
    expect(noPrimaryStages!.incomplete.some(s => s.reason === 'orphan_voices_dir' && s.reader === 'pass-dir/pass-p2-voices')).toBe(true);

    const cleanFcP1 = createPassDirFixture(mkRunRoot(), 'pass-p1', [
      { reader: 'fix-check', role: 'fix-check', stage: 'specialists', tree: TREE_2 },
    ]);
    expect(evaluateReviewRun({
      summary: { passes: 0, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, fix_checks: 1, scope: 'unknown', review_complete: true, review_tree: TREE_2 },
      rows: [],
      files: [cleanFcP1.ledger, orphanV2.ledger],
      run: rootNoPrimary, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
    })).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });

    // 11. Negative: mixed pass+fix-check ledger on wrong tree and targetedOnly pass-p2 on wrong tree both refuse REVIEW_TREE_MISMATCH.
    const rootWrongTree = mkRunRoot();
    const mixedP1 = createPassDirFixture(rootWrongTree, 'pass-p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_3 },
      { reader: 'fix-check', role: 'fix-check', stage: 'specialists', tree: TREE_2 },
    ]);
    const loggedP1T2 = {
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen',
      status: 'clean', completed: true, converged: true, commit: '1111111',
      tree: SHA_2, wtree: SHA_2,
      review_binding: { state: 'verified', start_wtree: SHA_2, end_wtree: SHA_2, started_at: at(1) },
      findings: [],
    };
    const sumT2 = { passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen' as const, review_complete: true, review_tree: TREE_2 };
    const okCleanP1T2 = createPassDirFixture(mkRunRoot(), 'pass-p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_2 },
    ]);
    const okCleanT2 = createPassDirFixture(mkRunRoot(), 'pass-p2', [
      { reader: 'targeted/auth', role: 'targeted', stage: 'voices', tree: TREE_2 },
    ]);
    expect(evaluateReviewRun({
      summary: sumT2, rows: [loggedP1T2], files: [okCleanP1T2.ledger, okCleanT2.ledger],
      run: rootWrongTree, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
    })).toEqual({ mode: 'strict' });
    expect(evaluateReviewRun({
      summary: sumT2, rows: [loggedP1T2], files: [mixedP1.ledger],
      run: rootWrongTree, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
    })).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    const rootWrongTargeted = mkRunRoot();
    const okP1T2 = createPassDirFixture(rootWrongTargeted, 'pass-p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_2 },
    ]);
    const wrongT2 = createPassDirFixture(rootWrongTargeted, 'pass-p2', [
      { reader: 'targeted/auth', role: 'targeted', stage: 'voices', tree: TREE_3 },
    ]);
    expect(evaluateReviewRun({
      summary: sumT2, rows: [loggedP1T2], files: [okP1T2.ledger, wrongT2.ledger],
      run: rootWrongTargeted, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
    })).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    // 12. Negative: unjudged targetedOnly pass-p2 holding an unrecorded security blocker is never voided by a later primary pass-p3.
    const unjudgedTargetedPasses: LedgerPass[] = [
      { ...pass(0, []), name: 'pass-p1', judged: true },
      { ...pass(10, ['pass-p2/targeted#1']), name: 'pass-p2', judged: false, targetedOnly: true },
      { ...pass(20, []), name: 'pass-p3', judged: true },
    ];
    const unjudgedRows = [row('review', 5, [], { pass: 1, commit: '1111111' }), row('review', 25, [], { pass: 3, commit: '3333333' })];
    expect([...voidedLedgerIndices(unjudgedRows, SINCE, unjudgedTargetedPasses)]).toEqual([]);
    const unjudgedSum = summarizeReviewLoop(
      unjudgedRows,
      SINCE,
      [[], [blocker('pass-p2', 'targeted#1', 'src/auth.ts:10')], []],
      unjudgedTargetedPasses,
    );
    expect(unjudgedSum.voided).toBeUndefined();
    expect(unjudgedSum.unrecorded).toBe(1);

    // 13. Negative: exact #2 rerun key cannot hide blocked or stale base red-team in another ledger or blocked base in same ledger.
    const rootExactRerun = mkRunRoot();
    const otherBlockedRt = createPassDirFixture(rootExactRerun, 'other', [
      { reader: 'red-team', role: 'red-team', stage: 'red-team', tree: TREE_1, blockedReason: 'brief incompatible' },
    ]);
    const p1ExactRerun = createPassDirFixture(rootExactRerun, 'p1', [
      { reader: 'red-team#2', role: 'red-team', stage: 'red-team', tree: TREE_2 },
    ]);
    const p1ExactMfPath = path.join(path.dirname(p1ExactRerun.ledger), 'pass-manifest.json');
    const p1ExactMf = JSON.parse(fs.readFileSync(p1ExactMfPath, 'utf8')) as Manifest;
    p1ExactMf.readers = [
      { reader: 'red-team', stage: 'red-team', role: 'red-team', state: 'collected', quarantined: { at: at(1), file: p1ExactRerun.ledger }, superseded_by: 'red-team#2', title: 'rt', effort: 'high' },
      { reader: 'red-team#2', stage: 'red-team', role: 'red-team', state: 'collected', attempt: 2, title: 'rt2', effort: 'high' },
    ];
    writeManifest(p1ExactMfPath, p1ExactMf);
    const exactRerunForeign = evaluateRunStages({ ledgers: [otherBlockedRt.ledger, p1ExactRerun.ledger], currentTree: TREE_2, workdirClean: true });
    expect(exactRerunForeign!.review_complete).toBe(false);
    expect(exactRerunForeign!.incomplete.some(s => s.reader === 'red-team' && s.owner === 'owner')).toBe(true);
    expect(exactRerunForeign!.incomplete.some(s => s.reader === 'red-team' && s.reason === 'duplicate_reader_ledger')).toBe(true);

    const rootSameLedgerBlocked = mkRunRoot();
    const p1SameBlocked = createPassDirFixture(rootSameLedgerBlocked, 'p1', [
      { reader: 'red-team', role: 'red-team', stage: 'red-team', tree: TREE_2, blockedReason: 'brief incompatible' },
      { reader: 'red-team#2', role: 'red-team', stage: 'red-team', tree: TREE_2 },
    ]);
    const p1SameMfPath = path.join(path.dirname(p1SameBlocked.ledger), 'pass-manifest.json');
    const p1SameMf = JSON.parse(fs.readFileSync(p1SameMfPath, 'utf8')) as Manifest;
    p1SameMf.readers = [
      { reader: 'red-team', stage: 'red-team', role: 'red-team', state: 'collected', quarantined: { at: at(1), file: p1SameBlocked.ledger }, superseded_by: 'red-team#2', title: 'rt', effort: 'high' },
      { reader: 'red-team#2', stage: 'red-team', role: 'red-team', state: 'collected', attempt: 2, title: 'rt2', effort: 'high' },
    ];
    writeManifest(p1SameMfPath, p1SameMf);
    const sameBlockedRep = evaluateRunStages({ ledgers: [p1SameBlocked.ledger], currentTree: TREE_2, workdirClean: true });
    expect(sameBlockedRep!.review_complete).toBe(false);
    expect(sameBlockedRep!.incomplete.some(s => s.reader === 'red-team' && s.owner === 'owner')).toBe(true);

    // 14. Negative: non-#N superseded_by (outside-voice -> outside-voice/opus-read-only) cannot hide blocked outside-voice
    // in the same ledger or another ledger, and cross-role superseded_by fails closed.
    const rootCyberBlocked = mkRunRoot();
    const pvCyberBlocked = createPassDirFixture(rootCyberBlocked, 'pass-p1-voices', [
      { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', tree: TREE_2, blockedReason: 'brief incompatible' },
      { reader: 'outside-voice/opus-read-only', role: 'outside-voice', stage: 'voices', tree: TREE_2 },
    ]);
    const pvCyberMfPath = path.join(path.dirname(pvCyberBlocked.ledger), 'pass-manifest.json');
    const pvCyberMf = JSON.parse(fs.readFileSync(pvCyberMfPath, 'utf8')) as Manifest;
    pvCyberMf.readers = [
      { reader: 'outside-voice', stage: 'voices', role: 'outside-voice', state: 'collected', superseded_by: 'outside-voice/opus-read-only', title: 'ov', effort: 'high' },
      { reader: 'outside-voice/opus-read-only', stage: 'voices', role: 'outside-voice', state: 'collected', retry_of: 'outside-voice', title: 'ov2', effort: 'high' },
    ];
    writeManifest(pvCyberMfPath, pvCyberMf);
    const cyberBlockedRep = evaluateRunStages({ ledgers: [pvCyberBlocked.ledger], currentTree: TREE_2, workdirClean: true });
    expect(cyberBlockedRep!.review_complete).toBe(false);
    expect(cyberBlockedRep!.incomplete.some(s => s.reader === 'outside-voice' && s.owner === 'owner')).toBe(true);

    // 15. Positive: paired pass-p1 + pass-p1-voices manifests succeed in BOTH ledger orders when outside-voice completes via planCyberRetry.
    const rootPairedCyber = mkRunRoot();
    const p1Paired = createPassDirFixture(rootPairedCyber, 'pass-p1', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_2 },
    ]);
    const p1PairedMfPath = path.join(path.dirname(p1Paired.ledger), 'pass-manifest.json');
    const p1PairedMf = JSON.parse(fs.readFileSync(p1PairedMfPath, 'utf8')) as Manifest;
    p1PairedMf.readers.push({ reader: 'outside-voice', stage: 'voices', role: 'outside-voice', state: 'planned', title: 'ov', effort: 'high' });
    writeManifest(p1PairedMfPath, p1PairedMf);
    const p1vPaired = createPassDirFixture(rootPairedCyber, 'pass-p1-voices', [
      { reader: 'outside-voice/opus-read-only', role: 'outside-voice', stage: 'voices', tree: TREE_2 },
    ]);
    const p1vPairedMfPath = path.join(path.dirname(p1vPaired.ledger), 'pass-manifest.json');
    const p1vPairedMf = JSON.parse(fs.readFileSync(p1vPairedMfPath, 'utf8')) as Manifest;
    p1vPairedMf.readers = [
      { reader: 'outside-voice', stage: 'voices', role: 'outside-voice', state: 'failed', superseded_by: 'outside-voice/opus-read-only', title: 'ov', effort: 'high' },
      { reader: 'outside-voice/opus-read-only', stage: 'voices', role: 'outside-voice', state: 'collected', retry_of: 'outside-voice', title: 'ov2', effort: 'high' },
    ];
    writeManifest(p1vPairedMfPath, p1vPairedMf);
    for (const order of [[p1Paired.ledger, p1vPaired.ledger], [p1vPaired.ledger, p1Paired.ledger]]) {
      const rep = evaluateRunStages({ ledgers: order, currentTree: TREE_2, workdirClean: true });
      expect(rep!.review_complete).toBe(true);
      expect(rep!.bound.map(s => s.reader).sort()).toEqual(['outside-voice/opus-read-only', 'specialist-batched']);
    }

    // 16. Negative: pass-p2/pass-manifest.json pointing m.ledger at another ledger with an empty pass-p2 ledger fails closed.
    const rootForgedMf = mkRunRoot();
    const goodLedger = createPassDirFixture(rootForgedMf, 'good', [
      { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', tree: TREE_2 },
    ]);
    const forgedDir = path.join(rootForgedMf, 'pass-p2');
    fs.mkdirSync(forgedDir, { recursive: true });
    const forgedLedger = path.join(forgedDir, 'review-ledger.jsonl');
    fs.writeFileSync(forgedLedger, '');
    writeManifest(path.join(forgedDir, 'pass-manifest.json'), {
      version: 1, pass: 'pass-p2', out: forgedDir, ledger: goodLedger.ledger, merged: path.join(forgedDir, 'merged.jsonl'),
      base: 'main', diff_base: '0'.repeat(40), stack: 'ts', test_fw: 'bun', learnings: null, checklist_root: forgedDir, next: 'full',
      plan_lines: [], readers: [{ reader: 'specialist-batched', stage: 'specialists', role: 'specialist-batched', state: 'planned', title: 's', effort: 'high' }],
    });
    const forgedRep = evaluateRunStages({ ledgers: [goodLedger.ledger, forgedLedger], currentTree: TREE_2, workdirClean: true });
    expect(forgedRep!.review_complete).toBe(false);
    expect(forgedRep!.incomplete.some(s => s.reason === 'manifest_ledger_mismatch' && s.reader === 'pass-dir/pass-p2')).toBe(true);

    // 17. Positive & Negative: voices-only pass (docs+numbers / leanPlan) with pass-p1-voices and bound review pass 1 row
    // clears both evaluateRunStages and evaluateReviewRun, while a voices manifest planning unrun primary readers fails closed.
    const rootVoicesOnly = mkRunRoot();
    const voicesOnlyPass = createPassDirFixture(rootVoicesOnly, 'pass-p1-voices', [
      { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', tree: TREE_2 },
    ]);
    const voicesOnlyStages = evaluateRunStages({ ledgers: [voicesOnlyPass.ledger], currentTree: TREE_2, workdirClean: true });
    expect(voicesOnlyStages!.review_complete).toBe(true);
    expect(evaluateReviewRun({
      summary: sumT2, rows: [loggedP1T2], files: [voicesOnlyPass.ledger],
      run: rootVoicesOnly, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
    })).toEqual({ mode: 'strict' });

    const voicesWithUnrunPrimary = createPassDirFixture(mkRunRoot(), 'pass-p1-voices', [
      { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', tree: TREE_2 },
    ]);
    const badVoicesMfPath = path.join(path.dirname(voicesWithUnrunPrimary.ledger), 'pass-manifest.json');
    const badVoicesMf = JSON.parse(fs.readFileSync(badVoicesMfPath, 'utf8')) as Manifest;
    badVoicesMf.readers.push({ reader: 'specialist-batched', stage: 'specialists', role: 'specialist-batched', state: 'planned', title: 's', effort: 'high' });
    writeManifest(badVoicesMfPath, badVoicesMf);
    expect(evaluateReviewRun({
      summary: sumT2, rows: [loggedP1T2], files: [voicesWithUnrunPrimary.ledger],
      run: rootVoicesOnly, since: SINCE, base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
    })).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
  });
});

