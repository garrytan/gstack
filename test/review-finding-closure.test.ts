/**
 * An open blocking finding stays open, under its own id, across passes and across /ship runs, until a later review answers that id with
 * evidence or its owner rules on it (docs/review-policy.md#what-closes-a-finding).
 *
 * Every case drives the real commands in a throwaway repository: gstack-review-log, gstack-review-plan, gstack-review-dispatch,
 * gstack-review-scope summary, gstack-approvals and gstack-ship-receipt write. Reader replies are canned; no model runs.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { evaluateDispatchGate, readBranchRoundSummary, unresolvedCapStopAt } from '../lib/branch-review-rounds';
import { checkoutTree, earlierOpenText } from '../lib/review-brief';
import { findingClosureAt } from '../lib/review-finding-closure';
import { readManifest } from '../lib/review-pass';
import { blockingHigh, branch, CORRECTNESS, critical, expectRefused, expectShips, note, PRIVACY, raised, removeBranches, type Finding, type Branch } from './helpers/finding-closure-fixture';
import { saveReaderAnswers } from './helpers/reviewer-answer';

const onPosix = process.platform === 'win32' ? describe.skip : describe;
removeBranches({ GSTACK_SESSION_KIND: 'unattended' });

onPosix('an open blocking finding does not disappear', () => {
  const later: Array<[string, Finding, (b: Branch) => void, Finding[]]> = [
    ['a new run never mentions a critical after an unrelated change', critical, b => { b.commit('src/other.ts', 'export const other = 3;\n'); b.newRun(); }, []],
    ['a new run never mentions a blocking HIGH at the same commit', blockingHigh, b => b.newRun(), []],
    ['a changed line and a clean review never mention a blocking HIGH', blockingHigh, b => { b.commit('src/app.ts', b.app('fixed')); b.newRun(); }, []],
    ['a fix trailer and a clean review never mention a blocking HIGH', blockingHigh, b => b.commit('src/app.ts', b.app('fixed'), `fix\n\nReview-Finding: ${CORRECTNESS} reader=adversarial-native`), []],
    ['the same run lowers a critical to a MEDIUM note', critical, () => {}, [note(PRIVACY)]],
    ['a new run lowers a blocking HIGH to a note', blockingHigh, b => { b.commit('src/other.ts', 'export const other = 3;\n'); b.newRun(); }, [note(CORRECTNESS)]],
    ['a new run rewords its category', critical, b => { b.commit('src/other.ts', 'export const other = 3;\n'); b.newRun(); }, [note('src/app.ts:3:maintainability')]],
    ['the author\'s own fixed row after the line changed', critical, b => b.commit('src/app.ts', b.app('fixed')), [{ ...critical, action: 'fixed' }]],
    ['a new run defers a P0 as outside the diff', { ...raised('src/kept.ts:1:correctness', 'P0'), blocking: undefined }, b => b.newRun(), [{ ...raised('src/kept.ts:1:correctness', 'P0'), blocking: false, action: 'deferred', locus: 'outside', scope: 'defer' }]],
    ['a new run notes a [CRITICAL]', { ...raised(CORRECTNESS, '[CRITICAL]'), blocking: undefined }, b => b.newRun(), [{ ...raised(CORRECTNESS, '[CRITICAL]'), blocking: false, action: 'noted' }]],
    ['a row says only auto-fixed after the line changed', critical, b => b.commit('src/app.ts', b.app('fixed')), [{ ...critical, action: 'auto-fixed' }]],
  ];
  for (const [name, first, between, second] of later) {
    test(name, () => {
      const b = branch();
      b.review([first]);
      between(b);
      b.review(second, { pass: 2 });
      expectRefused(b, String(first.fingerprint));
    }, 120_000);
  }

  const unplaced: Array<[string, string]> = [
    ['no file', 'The projection discloses a private field.'],
    ['a filename without a line', 'app.ts discloses a private field.'],
    ['another file named first', 'Compare src/other.ts:1 for context. The projection in src/app.ts:3 discloses a private field.'],
  ];
  for (const [shape, summary] of unplaced) {
    test(`a privacy HIGH logged as a note with ${shape} outlives a change to another file, and its answer by id closes it`, () => {
      const b = branch();
      const id = 'p1/red-team#1', finding = { id: 'red-team#1', ledger_id: id, severity: 'HIGH', category: 'privacy', summary, action: 'noted', blocking: false };
      b.review([finding]);
      expectRefused(b, id);
      b.commit('src/other.ts', 'export const other = 3;\n');
      b.newRun();
      b.review([]);
      expectRefused(b, id);
      b.commit('src/app.ts', b.app('fixed'));
      b.review([b.closed({ fingerprint: id, severity: 'HIGH' })], { pass: 2 });
      expectShips(b);
    }, 120_000);
  }

  test('an answer without evidence, or with evidence from another commit, does not count', () => {
    const b = branch();
    b.review([critical]);
    b.commit('src/app.ts', b.app('fixed'));
    b.review([{ ...critical, action: undefined, status: 'verified_closed' }], { pass: 2, older: true });
    expectRefused(b, PRIVACY);
    b.review([b.closed(critical, { revision_sha: b.git('rev-parse', 'HEAD~1') })], { pass: 3, older: true });
    expectRefused(b, PRIVACY);
  }, 120_000);

  test('an answer to one finding does not close another, and a later reopening needs a new answer', () => {
    const b = branch();
    b.review([critical, blockingHigh]);
    b.commit('src/app.ts', b.app('fixed'));
    b.review([b.closed(critical)], { pass: 2 });
    expect(b.plan().earlier_open.map((f: Finding) => f.finding)).toEqual([CORRECTNESS]);
    b.review([critical], { pass: 3 });
    b.commit('src/other.ts', 'export const other = 3;\n');
    b.review([], { pass: 4 });
    expect(b.plan().earlier_open.map((f: Finding) => f.finding).sort()).toEqual([CORRECTNESS, PRIVACY]);
  }, 120_000);
});

onPosix('only a reviewer\'s saved reply confirms a finding', () => {
  const start = (b: Branch) => b.ok('gstack-review-log', '--start', 'review').out.trim().split('\n')[0]!;
  const row = (findings: Finding[], o: Finding = {}) => JSON.stringify({ skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', status: 'clean', issues_found: 0, critical: 0, informational: 0, completed: true, converged: true, findings, ...o });
  for (const first of [critical, blockingHigh, { ...critical, action: 'fixed' }, raised(CORRECTNESS, 'MEDIUM')]) {
    test(`a hand-written confirmation of a ${first.severity} logged as ${first.action} is refused until a reply answers it`, () => {
      const b = branch(), id = String(first.fingerprint);
      b.review([first]);
      b.commit('src/app.ts', b.app('fixed'));
      const claim = b.closed(first), token = start(b), file = path.join(b.root, 'claims.jsonl');
      fs.writeFileSync(file, `${JSON.stringify({ ...claim, disposition: 'fixed' })}\n`);
      const inline = () => b.bin('gstack-review-log', '--finish', token, row([claim]));
      const saved = () => b.bin('gstack-review-log', '--finish', token, '--findings', file, row([], { findings: undefined, status: undefined, issues_found: undefined, critical: undefined, informational: undefined }));
      for (const r of [inline(), saved()]) expect([r.status, r.err.includes('REVIEW_ANSWER_UNPROVEN'), r.err.includes(id)], r.err).toEqual([1, true, true]);
      saveReaderAnswers(b, ['src/other.ts:1:correctness']);
      expect(inline().status).toBe(1);
      saveReaderAnswers(b, [id]);
      const r = saved();
      expect(r.status, r.err).toBe(0);
      expectShips(b);
    }, 120_000);
  }

  test('two findings under one id are both put to the reviewer who answers it', () => {
    for (const action of ['open', 'fixed']) {
      const b = branch(), other = 'The total also counts a deleted row.';
      b.review([{ ...critical, action }, { ...critical, action, summary: other, raised_by: 'red-team' }]);
      b.commit('src/app.ts', b.app('fixed'));
      const [found, ...rest] = b.plan().earlier_open;
      expect(rest).toEqual([]);
      for (const summary of [critical.summary, other]) expect(earlierOpenText([found])).toContain(String(summary));
    }
  }, 120_000);

  test('a critical first logged as already closed needs a reply too, and nobody logs a reply by hand', () => {
    const b = branch();
    b.commit('src/app.ts', b.app('fixed'));
    const token = start(b), log = (json: string) => b.bin('gstack-review-log', '--finish', token, json);
    expect(log(row([b.closed(critical)])).err).toContain('REVIEW_ANSWER_UNPROVEN');
    expect(log(row([b.closed(critical)], { skill: 'reader-answer' })).status).toBe(1);
    expect(log(row([b.closed(note(CORRECTNESS, 'INFORMATIONAL'))])).status).toBe(0);
  }, 120_000);

  test('a confirmation an older version logged still counts for a finding a review raised, and never for the author\'s own fix', () => {
    for (const [first, ships] of [[critical, true], [{ ...critical, action: 'fixed' }, false]] as Array<[Finding, boolean]>) {
      const b = branch();
      b.review([first], { older: '2026-12-22T11:00:00.000Z' });
      b.commit('src/app.ts', b.app('fixed'));
      b.review([b.closed(critical)], { pass: 2, older: true });
      b.newRun('2026-12-22T10:00:00.000Z');
      if (ships) expectShips(b); else expectRefused(b, PRIVACY);
    }
  }, 120_000);

  test('one reviewer\'s confirmation is enough, even from the one that raised it, until the finding\'s file changes', () => {
    for (const action of ['open', 'fixed']) {
      const b = branch(), raisedBy = { ...critical, action, raised_by: 'adversarial-native' };
      b.review([raisedBy]);
      b.commit('src/app.ts', b.app('fixed'));
      expect(saveReaderAnswers(b, [PRIVACY])).toContain('EARLIER_ANSWERED: reader=adversarial-native');
      expect(b.plan().earlier_open).toBeUndefined();
      b.commit('src/other.ts', 'export const other = 3;\n');
      b.newRun();
      expect(b.plan().earlier_open).toBeUndefined();
      b.review(action === 'fixed' ? [{ ...critical, action }] : []);
      expectShips(b);
      b.commit('src/app.ts', b.app('changed again'));
      b.newRun();
      expect(b.plan().earlier_open.map((f: Finding) => f.finding)).toEqual([PRIVACY]);
      b.review([]);
      expectRefused(b, PRIVACY);
    }
  }, 240_000);

  for (const confirmed of [false, true]) {
    test(`a critical logged as fixed${confirmed ? ' and confirmed' : ''}, whose fix a later commit removes, still blocks after a clean review that never mentions it`, () => {
      const b = branch();
      b.review([{ ...critical, action: 'fixed' }]);
      b.commit('src/app.ts', b.app('fixed'));
      if (confirmed) saveReaderAnswers(b, [PRIVACY]);
      b.review([], { pass: 2 });
      if (confirmed) expectShips(b); else expectRefused(b, PRIVACY);
      b.commit('src/app.ts', b.app('fix removed'));
      b.newRun();
      expect(b.plan().earlier_open.map((f: Finding) => f.finding)).toEqual([PRIVACY]);
      b.review([]);
      expectRefused(b, PRIVACY);
    }, 120_000);
  }

  test('a branch cut back to docs keeps an answer it already had, and still owes one it never had', () => {
    for (const answered of [true, false]) {
      const b = branch();
      b.review([critical]);
      b.commit('src/app.ts', b.app('fixed'));
      if (answered) saveReaderAnswers(b, [PRIVACY]);
      b.git('reset', '-q', '--hard', 'origin/main');
      b.put('GUIDE.md', '# Guide\n\nRun the worker from the project folder.\n');
      b.git('add', '-A'); b.git('commit', '-qm', 'docs');
      expect((b.plan().earlier_open ?? []).map((f: Finding) => f.finding)).toEqual(answered ? [] : [PRIVACY]);
    }
  }, 120_000);
});

onPosix('an open blocking finding outlives its record moving', () => {
  const savedFindings = (b: Branch) => { const dir = path.join(b.root, 's'); return path.join(dir, fs.readdirSync(dir).find(f => f.startsWith('findings-'))!); };
  const moveOn = (b: Branch) => { b.commit('src/other.ts', `export const other = ${Date.now()};\n`); b.newRun(); };
  const openIds = (b: Branch): string[] => (b.plan().earlier_open ?? []).map((f: Finding) => String(f.finding));

  test('an earlier review whose findings file is gone or edited stays open until a review answers for it', () => {
    for (const lose of [(f: string) => fs.rmSync(f), (f: string) => fs.writeFileSync(f, '')]) {
      const b = branch();
      b.review([critical], { file: true });
      lose(savedFindings(b));
      moveOn(b);
      b.review([]);
      const [id] = openIds(b);
      expect(id).toStartWith('unreadable-review:');
      expectRefused(b, id!);
      b.review([b.closed({ fingerprint: id, severity: 'CRITICAL' })], { pass: 2 });
      expectShips(b);
    }
  }, 180_000);

  test('a critical whose first log row already says verified_closed is open, and one an earlier row raised is listed once', () => {
    const only = branch();
    only.review([]);
    only.review([only.closed(critical)], { pass: 2, older: true });
    expectRefused(only, PRIVACY);
    const b = branch();
    b.review([critical]);
    b.commit('src/app.ts', `// moved\n${b.app('broken')}`);
    b.review([b.closed({ ...critical, fingerprint: 'src/app.ts:4:privacy', line: 4 })], { pass: 2, older: '2026-12-23T04:00:00.000Z' });
    expect(openIds(b)).toEqual([PRIVACY]);
  }, 180_000);

  test('an unchanged findings file is read under today\'s rules when its row was counted under older ones, and a lost file with nothing open holds nothing', () => {
    const b = branch(), privacy = { ...note(PRIVACY, 'HIGH'), summary: 'The projection discloses a private field.' };
    b.review([privacy], { file: true });
    const rows = fs.readFileSync(b.log(), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    fs.writeFileSync(b.log(), rows.map(x => `${JSON.stringify({ ...x, status: 'clean', unresolved: 0, critical_gaps: 0, findings_open: 0, findings_resolved: 1 })}\n`).join(''));
    moveOn(b);
    b.review([]);
    expectRefused(b, PRIVACY);
    fs.rmSync(savedFindings(b));
    expect(openIds(b)).toEqual([]);
  }, 120_000);

  test('a review log that exists and cannot be read refuses instead of reading as empty', () => {
    const b = branch();
    b.review([critical]);
    fs.rmSync(b.log());
    fs.mkdirSync(b.log());
    const found = findingClosureAt(b.work, b.env, { reviewLogs: [{ file: b.log(), branchId: 'b' }], stateRoot: path.join(b.root, 's'), branch: 'feat', head: b.head(), tree: b.git('rev-parse', 'HEAD^{tree}'), base: 'main', baseRef: 'origin/main', isRuled: () => false });
    expect(found.open.map(f => f.finding)).toEqual(['unreadable-review-log:feat-reviews.jsonl']);
    fs.rmdirSync(b.log());
    expect(openIds(b)).toEqual([]);
  }, 120_000);

  test('a critical raised on uncommitted work at the base commit stays open once committed, and one whose commit landed does not', () => {
    const b = branch();
    b.git('reset', '-q', 'HEAD~1');
    b.review([critical]);
    b.git('commit', '-qam', 'feature');
    moveOn(b);
    b.review([]);
    expectRefused(b, PRIVACY);

    const landed = branch();
    landed.review([critical]);
    landed.git('push', '-q', 'origin', 'feat:main');
    moveOn(landed);
    landed.review([]);
    expectShips(landed);
  }, 180_000);

  test('a recorded branch rename keeps its open finding, and the answer or ruling it already had', () => {
    const renamed = (first: Finding, answer?: (b: Branch) => void): Branch => {
      const b = branch();
      b.review([first]);
      answer?.(b);
      moveOn(b);
      b.review([], { recorded: true });
      b.ok('gstack-review-continuity', 'snapshot', '--task', 'T1', '--base', 'main');
      b.git('branch', '-m', 'renamed');
      b.ok('gstack-review-continuity', 'transition', '--task', 'T1', '--from', 'feat', '--to', 'renamed', '--base', 'main');
      return b;
    };
    const write = (b: Branch) => b.bin('gstack-ship-receipt', 'write', '--base', 'main', '--session-kind', 'unattended');
    const open = renamed(critical), refused = write(open);
    expect(refused.status).not.toBe(0);
    expect(refused.err).toContain('RECEIPT_BLOCKER_OPEN');
    expect(refused.err).toContain(PRIVACY);
    expect(open.plan().next.step).not.toBe('done');
    open.review([open.closed(critical)], { pass: 2 });
    expectShips(open);
    const answered = renamed(critical, b => { b.commit('src/app.ts', b.app('fixed')); b.review([b.closed(critical)], { pass: 2 }); }), kept = write(answered);
    expect(openIds(answered)).toEqual([]);
    expect(kept.status, kept.err).toBe(0);
    expect(openIds(renamed(blockingHigh, b => { b.ok('gstack-approvals', 'rule', '--finding', CORRECTNESS, '--head', b.head(), '--reason', 'bounded and reversible', '--words', 'ship it as a note', '--by', 'Pat Reviewer'); }))).toEqual([]);
  }, 240_000);

  test('raising a critical again as a blocking HIGH does not make it closable by a deferral', () => {
    const b = branch(), id = 'src/kept.ts:1:correctness';
    b.review([raised(id, 'CRITICAL')]);
    b.review([raised(id, 'HIGH')], { pass: 2 });
    moveOn(b);
    b.review([{ ...raised(id, 'HIGH'), blocking: false, action: 'deferred', locus: 'outside', scope: 'defer' }]);
    expectRefused(b, id);
  }, 120_000);

  test('an open gate finding stops for its owner instead of paying for a reader whose answer cannot close it', () => {
    const b = branch(), gate = { gate: 'RH-15', gate_id: 'gate-1' };
    b.review([{ ...critical, ...gate }]);
    b.review([critical], { pass: 2 });
    moveOn(b);
    b.review([]);
    const plan = b.plan();
    expect(plan.next.step).toBe('stop');
    expect(plan.next.reason).toContain('gstack-approvals gate');
    expect(plan.dispatches).toEqual([]);
    expectRefused(b, PRIVACY);
  }, 120_000);

  test('an earlier open finding still asks for its test when a platform review would otherwise stand in for every reader', () => {
    const b = branch();
    b.review([critical]);
    b.git('checkout', '-q', 'main');
    b.put('.gstack/ship-policy.json', `${JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(b.work, '.gstack/ship-policy.json'), 'utf8')), min_gstack_version: '1.94.30.0', review: { platform: 'on' } })}\n`);
    b.git('commit', '-qam', 'turn on platform review');
    b.git('push', '-q', 'origin', 'main');
    b.git('checkout', '-qB', 'feat', 'main');
    b.put('docs/guide.md', '# Guide\n\nRead this first.\n');
    b.git('add', '-A'); b.git('commit', '-qm', 'docs');
    const shim = path.join(b.root, 'gh-shim');
    fs.mkdirSync(shim);
    fs.writeFileSync(path.join(shim, 'gh'), `#!/bin/sh\ncase "$1" in\n  pr) echo '{"number":42}' ;;\n  api) echo '${JSON.stringify([[{ id: 99, user: { login: 'capy-ai[bot]' }, commit_id: b.head(), state: 'COMMENTED' }]])}' ;;\nesac\n`, { mode: 0o755 });
    b.env.PATH = `${shim}:${b.env.PATH}`;
    const plan = JSON.parse(b.ok('gstack-review-plan', '--base', 'main', '--gate-tagged', '0', '--pass', '0', '--last', 'none', '--pr', '42', '--json').out);
    expect(plan.next.step).toBe('prove');
    expect(plan.dispatches).toEqual([]);
    expect(plan.earlier_open.map((f: Finding) => f.finding)).toEqual([PRIVACY]);
  }, 120_000);
});

onPosix('a finding that a review or its owner answers still ships', () => {
  test('a below-critical blocker deferred on a file outside the PR ships', () => {
    const b = branch(), kept = raised('src/kept.ts:1:correctness', 'HIGH');
    b.review([kept]);
    b.commit('src/other.ts', 'export const other = 3;\n');
    b.newRun();
    b.review([{ ...kept, blocking: false, action: 'deferred', locus: 'outside', scope: 'defer' }]);
    expectShips(b);
  }, 120_000);

  test('a real fix clears in the one review that runs anyway, across runs, with or without an action beside verified_closed', () => {
    const b = branch();
    b.review([critical, blockingHigh]);
    b.commit('src/app.ts', b.app('fixed'));
    b.newRun();
    b.review([{ ...b.closed(critical), action: 'fixed' }, { ...b.closed(blockingHigh), action: 'closed' }]);
    expectShips(b);
  }, 120_000);

  for (const action of ['fixed', undefined]) {
    test(`a commit to another file or to its own file after a confirmed fix never stops the branch, and a finding that comes back blocks shipping (action ${action ?? 'left out'})`, () => {
      const b = branch(), sum = readBranchRoundSummary(b.work, b.env, { base: 'main' })!, rounds: Finding[] = [], rows: Finding[] = [];
      for (const f of [sum.file, sum.review_log]) fs.mkdirSync(path.dirname(f), { recursive: true });
      const pass = (state: 'open' | 'confirmed' | 'elsewhere') => {
        const n = rounds.length + 1, after = (ms: number) => new Date(Date.parse('2026-12-22T12:00:00.000Z') + n * 60_000 + ms).toISOString(), at = after(0);
        if (state === 'elsewhere') b.commit('src/other.ts', `export const other = ${n};\n`);
        else b.commit('src/app.ts', b.app(`step ${n}`));
        const head = b.head(), tree = b.git('rev-parse', 'HEAD^{tree}'), status = state === 'open' ? 'issues_found' : 'clean';
        const gate = evaluateDispatchGate(b.work, b.env, { kind: 'pass', nextStep: 'full', base: 'main' })!;
        expect(gate.allowed, `review ${n}: ${gate.reason}`).toBe(true);
        rounds.push({ id: `r${n}`, pass_id: `p${n}`, round_kind: 'full', source: 'dispatch', head, tree, wtree: tree, started_at: at, completed_at: at, status, blocking_open: state === 'open' ? [PRIVACY] : [], evidence_paths: [] });
        rows.push({
          skill: 'review', via: 'ship', pass: n, commit_full: head, tree, wtree: tree, timestamp: after(2_000), status, completed: true, converged: true, review_binding: { state: 'verified', start_wtree: tree, end_wtree: tree, started_at: after(1_000) },
          findings: state === 'elsewhere' ? [] : [state === 'open' ? critical : { ...b.closed(critical), action }],
        });
        fs.writeFileSync(sum.file, JSON.stringify({ v: 1, branch: 'feat', slug: sum.slug, rounds, stops: [] }));
        fs.writeFileSync(sum.review_log, rows.map(r => `${JSON.stringify(r)}\n`).join(''));
        return unresolvedCapStopAt(b.work, b.env, { head, tree, base: 'main' }).blocked;
      };
      expect((['open', 'confirmed', 'elsewhere', 'confirmed', 'confirmed', 'open', 'confirmed'] as const).map(pass)).toEqual([true, false, false, false, false, true, false]);
    }, 120_000);
  }

  test('an answer counts when the same review raises something new, so only the new finding needs another answer', () => {
    const b = branch();
    const other = raised('src/other.ts:1:correctness', 'HIGH');
    b.review([critical]);
    b.commit('src/app.ts', b.app('fixed'));
    b.review([b.closed(critical), other], { pass: 2 });
    b.commit('src/other.ts', 'export const other = 3;\n');
    b.newRun();
    b.review([]);
    expect(b.plan().earlier_open.map((f: Finding) => f.finding)).toEqual([other.fingerprint]);
    b.review([b.closed(other)], { pass: 2 });
    expectShips(b);
  }, 120_000);

  test('an answer logged through --findings with disposition fixed ships, and the author\'s disposition fixed alone does not', () => {
    const b = branch();
    b.review([critical]);
    b.commit('src/app.ts', b.app('fixed'));
    b.newRun();
    b.review([{ ...critical, action: undefined, disposition: 'fixed' }], { file: true });
    expectRefused(b, PRIVACY);
    b.review([{ ...b.closed(critical), disposition: 'fixed' }], { file: true, pass: 2 });
    expectShips(b);
  }, 120_000);

  test('disposition "closed" says nothing about how a finding was settled: the logger refuses it by name, and a row already logged with it closes nothing', () => {
    const b = branch();
    b.review([critical]);
    b.commit('src/app.ts', b.app('still broken'));
    const token = b.ok('gstack-review-log', '--start', 'review').out.trim().split('\n')[0]!;
    const finish = (disposition: string, file?: boolean) => {
      const findings = [{ ...b.closed(critical), disposition }], saved = path.join(b.root, 's', `findings-${token}.jsonl`);
      fs.writeFileSync(saved, `${JSON.stringify(findings[0])}\n`);
      const row = { skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', completed: true, converged: true };
      return file
        ? b.bin('gstack-review-log', '--findings', saved, JSON.stringify(row), '--finish', token)
        : b.bin('gstack-review-log', '--finish', token, JSON.stringify({ ...row, status: 'clean', issues_found: 0, critical: 0, informational: 0, findings }));
    };
    for (const file of [false, true]) {
      const refused = finish('closed', file);
      expect(refused.status).not.toBe(0);
      expect(refused.err).toContain(PRIVACY);
      for (const accepted of ['"fixed"', '"deferred"', '"accepted"', '"partially_accepted"', '"rejected"', '"open"']) expect(refused.err).toContain(accepted);
    }
    saveReaderAnswers(b, [PRIVACY]);
    expect(finish('fixed').status).toBe(0);
    expectShips(b);
    const log = fs.readdirSync(path.join(b.root, 's'), { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('reviews.jsonl')).map(f => path.join(b.root, 's', f))[0]!;
    fs.writeFileSync(log, fs.readFileSync(log, 'utf8').split('\n').filter(l => !l.includes('"skill":"reader-answer"')).join('\n').replaceAll('"disposition":"fixed"', '"disposition":"closed"'));
    expectRefused(b, PRIVACY);
    b.commit('src/app.ts', b.app('fixed'));
    b.newRun();
    b.review([]);
    expect(b.plan().earlier_open.map((f: Finding) => f.finding)).toEqual([PRIVACY]);
    expectRefused(b, PRIVACY);
    b.review([{ ...b.closed(critical), disposition: 'fixed' }], { pass: 2 });
    expectShips(b);
  }, 120_000);

  test('a false alarm stays open on a reviewer\'s answer and ships on a run that shows it does not happen', () => {
    const b = branch();
    b.review([{ ...critical, ledger_id: 'p1/adversarial-native#1', raised_by: 'adversarial-native' }, { ...critical, ledger_id: 'p1/red-team#2', raised_by: 'red-team' }], { recorded: true });
    b.newRun();
    saveReaderAnswers(b, [PRIVACY]);
    b.review([], { recorded: true });
    expectRefused(b, PRIVACY);
    b.put('test/app.test.ts', "import { expect, test } from 'bun:test';\nimport { three } from '../src/app';\ntest('three is a label', () => { expect(three).toBe('broken'); });\n");
    b.git('add', '-A'); b.git('commit', '-qm', 'test');
    b.ok('gstack-review-log', '--not-a-bug', PRIVACY, '--test', 'test/app.test.ts');
    b.newRun();
    b.review([], { recorded: true });
    expectShips(b);
  }, 180_000);

  test('the answer outlives a commit to another file, and not an edit to the finding\'s file', () => {
    const b = branch();
    b.review([critical]);
    b.commit('src/app.ts', b.app('fixed'));
    b.review([b.closed(critical)], { pass: 2 });
    b.commit('src/other.ts', 'export const other = 3;\n');
    b.newRun();
    b.review([]);
    expectShips(b);
    b.commit('src/app.ts', b.app('fixed', 'later'));
    b.newRun();
    b.review([]);
    expectRefused(b, PRIVACY);
  }, 120_000);

  test('an answer holds across an owner-ruled edit to its file, read from the branch or from another checkout', () => {
    const b = branch();
    b.review([critical]);
    b.commit('src/app.ts', b.app('fixed'));
    b.review([b.closed(critical)], { pass: 2 });
    b.commit('src/app.ts', b.app('fixed', 'later'));
    const head = b.head(), open = () => unresolvedCapStopAt(b.work, b.env, { branch: 'feat', head, base: 'main' });
    expect(open()).toMatchObject({ blocked: true, blockers: [PRIVACY] });
    b.ok('gstack-approvals', 'rule', '--finding', 'edit:src/app.ts', '--head', head, '--reason', 'renames one constant', '--words', 'ship the edit', '--by', 'Pat Reviewer');
    expect(open()).toEqual({ blocked: false });
    b.git('checkout', '-q', 'main');
    expect(open()).toEqual({ blocked: false });
  }, 120_000);

  for (const finding of [blockingHigh, raised(CORRECTNESS, 'CRITICAL')]) test(`an owner ruling on a ${finding.severity} finding ships`, () => {
    const b = branch();
    b.review([finding]);
    b.ok('gstack-approvals', 'rule', '--finding', CORRECTNESS, '--head', b.head(), '--reason', 'bounded and reversible', '--words', 'ship it as a note', '--by', 'Pat Reviewer');
    b.commit('src/other.ts', 'export const other = 3;\n');
    b.newRun();
    b.review([]);
    const lines = b.ok('gstack-approvals', 'rulings').out.split('\n').filter(l => l.includes('Ruled note:')).join('\n');
    expect(b.plan().earlier_open).toBeUndefined();
    const r = b.ship({ body: `\n## Review notes\n\n${lines}\n` });
    expect(r.written, r.err).toBe(true);
  }, 120_000);

  for (const [how, row, file] of [
    ['a critical logged only as auto-fixed', { ...critical, action: 'auto-fixed' }, false],
    ['a blocking HIGH logged only as fixed', { ...blockingHigh, action: 'fixed' }, false],
    ['a critical whose saved finding says only disposition fixed', { ...critical, action: undefined, disposition: 'fixed' }, true],
    ['a critical whose saved finding says only status fixed', { ...critical, action: undefined, status: 'fixed' }, true],
  ] as Array<[string, Finding, boolean]>) {
    test(`${how} is asked about in the review its fix gets anyway, and ships once that review answers it`, () => {
      const b = branch(), id = String(row.fingerprint), first = b.head();
      b.review([row], { file });
      b.commit('src/app.ts', b.app('fixed'));
      const next = JSON.parse(b.ok('gstack-review-plan', '--base', 'main', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', first, '--json').out);
      expect([next.next.step, JSON.stringify(next.earlier_open)]).toEqual(['full', expect.stringContaining(id)]);
      b.newRun();
      b.review([]);
      expectRefused(b, id);
      b.review([b.closed({ ...row, disposition: undefined })], { pass: 2 });
      expectShips(b);
    }, 120_000);
  }

  test('a MEDIUM or a note its author fixed needs no answer', () => {
    const b = branch();
    b.review([raised(CORRECTNESS, 'MEDIUM', { action: 'fixed' }), { ...note('src/app.ts:2:testing', 'HIGH'), action: 'fixed' }]);
    b.commit('src/app.ts', b.app('fixed'));
    b.newRun();
    b.review([]);
    expectShips(b);
  }, 120_000);

  test('controls: a clean review, and an ordinary HIGH first recorded as a note', () => {
    const b = branch();
    b.review([note(CORRECTNESS, 'HIGH')]);
    expectShips(b);
  }, 120_000);

  const SPOT = 'src/app.ts:3', unnamed = (severity: string, o: Finding = {}): Finding => ({ fingerprint: SPOT, severity, summary: 'the total is slow', blocking: false, action: 'noted', ...o });
  test('a HIGH note open only because it named no category ships once a later row names an ordinary one', () => {
    const b = branch();
    b.review([unnamed('HIGH')]);
    expectRefused(b, SPOT);
    b.newRun();
    b.review([]);
    expectRefused(b, SPOT);
    b.commit('src/other.ts', 'export const other = 3;\n');
    b.newRun();
    b.review([unnamed('HIGH', { category: 'performance' })]);
    expectShips(b);
  }, 120_000);

  test('answers beside notes leave the row clean, and never stand in for an issue the row counted', () => {
    const b = branch();
    b.review([critical]);
    b.commit('src/app.ts', b.app('fixed'));
    saveReaderAnswers(b, [String(critical.fingerprint)]);
    const answer = b.closed(critical), noted = note('src/other.ts:1:maintainability', 'INFORMATIONAL');
    saveReaderAnswers(b, [PRIVACY]);
    const statusOf = (o: Finding, findings: Finding[]) => {
      const token = b.ok('gstack-review-log', '--start', 'review').out.trim().split('\n')[0]!;
      const logged = b.bin('gstack-review-log', '--finish', token, JSON.stringify({ skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', status: 'issues_found', issues_found: 0, critical: 0, informational: 1, completed: true, converged: true, ...o, findings }));
      return logged.status ? 'refused' : JSON.parse(fs.readFileSync(b.log(), 'utf8').trim().split('\n').at(-1)!).status;
    };
    expect(statusOf({}, [answer, noted])).toBe('clean');
    expect(statusOf({ issues_found: 1, critical: 1 }, [answer, noted])).not.toBe('clean');
    expect(statusOf({ issues_found: 1 }, [answer, { ...noted, action: 'open' }])).toBe('issues_found');
  }, 120_000);

  for (const [name, rows] of [
    ['a CRITICAL noted with no category', [unnamed('CRITICAL')]],
    ['a HIGH that was blocking before it was noted with no category', [unnamed('HIGH', { blocking: true, action: 'open' }), unnamed('HIGH')]],
  ] as Array<[string, Finding[]]>) {
    test(`${name} stays open when a later row names an ordinary category`, () => {
      const b = branch();
      for (const [i, row] of [...rows, unnamed(String(rows[0]!.severity), { category: 'performance' })].entries()) b.review([row], { pass: i + 1 });
      expectRefused(b, SPOT);
    }, 120_000);
  }
});

const staged = (b: any, mf: string) => { b.ok('gstack-review-dispatch', 'stage', '--manifest', mf, '--stage', 'red-team'); return readManifest(mf); };
onPosix('the reviewer is asked about each open finding by id', () => {
  test('a branch whose clean review ran before ids were passed on needs its test, not another reader', () => {
    const b = branch();
    b.review([critical]);
    b.commit('src/app.ts', b.app('fixed'));
    b.newRun();
    b.review([], { recorded: true });
    expectRefused(b, PRIVACY);

    const plan = b.plan();
    expect([plan.next.step, plan.dispatches]).toEqual(['prove', []]);
    expect(plan.next.reason).toContain(`gstack-review-log --fixed '${PRIVACY}' --test <test file>`);
    b.put('test/app.test.ts', "import { expect, test } from 'bun:test';\nimport { three } from '../src/app';\ntest('three keeps the last row', () => { expect(three).toBe('fixed'); });\n");
    b.git('add', '-A'); b.git('commit', '-qm', 'test');
    b.newRun();
    b.review([], { recorded: true });
    b.ok('gstack-review-log', '--fixed', PRIVACY, '--test', 'test/app.test.ts');
    expect(b.plan().earlier_open).toBeUndefined();
    expectShips(b);
  }, 180_000);

  const spare = (b: Branch, reply: (tree: string) => string) => {
    const out = path.join(b.root, 'run', 'p2'), prompt = path.join(b.root, 'spare.md'), saved = path.join(b.root, 'spare.txt');
    fs.writeFileSync(prompt, 'Check whether the old finding is fixed.\n');
    const extras = path.join(b.root, 'extras.json');
    fs.writeFileSync(extras, JSON.stringify([{ name: 'old-findings', prompt_file: prompt }]));
    b.ok('gstack-review-dispatch', 'pass', '--base', 'main', '--out', out, '--pass', 'p2', '--extras', extras, '--', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', b.git('rev-parse', 'HEAD~1'));
    const mf = path.join(out, 'pass-manifest.json'), extra = () => readManifest(mf).readers.find(r => r.prompt_file)!;
    if (!extra().file) b.ok('gstack-review-dispatch', 'stage', '--manifest', mf, '--stage', extra().stage);
    fs.writeFileSync(saved, reply(checkoutTree(b.work)!));
    return { brief: fs.readFileSync(extra().file!, 'utf8'), mark: (...state: string[]) => b.bin('gstack-review-dispatch', 'mark', '--manifest', mf, '--reader', extra().reader, '--state', ...(state.length ? state : ['collected', '--output', saved])) };
  };
  test('an extra reader is asked too, and saving its reply through mark records its answer', () => {
    const b = branch();
    b.review([{ ...critical, action: 'fixed' }]);
    b.commit('src/app.ts', b.app('fixed'));
    const x = spare(b, tree => `REVIEWED_TREE: ${tree}\nEARLIER_CLOSED: ${PRIVACY} | untestable: it only shows on a live service | read src/app.ts:3, every row is kept\n`);
    expect(x.brief).toContain(`\`${PRIVACY}\``);
    expect(b.plan().earlier_open.map((f: Finding) => f.finding)).toEqual([PRIVACY]);
    expect(x.mark().status).not.toBe(0);
    expect(b.plan().earlier_open).toHaveLength(1);
    for (const state of [['intent'], ['created', '--path', '1']]) expect(x.mark(...state).status).toBe(0);
    const marked = x.mark();
    expect([marked.status, marked.out.includes('EARLIER_ANSWERED: reader=')], marked.err + marked.out).toEqual([0, true]);
    expect(b.plan().earlier_open).toBeUndefined();
  }, 120_000);

  test('an extra reader that reviewed another tree, or a checkout with uncommitted changes, answers nothing', () => {
    const b = branch();
    b.review([critical]);
    b.commit('src/app.ts', b.app('fixed'));
    const x = spare(b, tree => `REVIEWED_TREE: ${tree.replace(/^./, c => (c === '0' ? '1' : '0'))}\nEARLIER_CLOSED: ${PRIVACY} | read it\n`);
    expect(x.mark().status).not.toBe(0);
    b.put('src/app.ts', b.app('uncommitted'));
    expect(saveReaderAnswers(b, [PRIVACY])).toContain('EARLIER_ANSWER_NOT_RECORDED:');
    b.git('checkout', '-q', '--', 'src/app.ts');
    expect(b.plan().earlier_open.map((f: Finding) => f.finding)).toEqual([PRIVACY, expect.stringMatching(/^unaccepted-answer:audit@/)]);
  }, 120_000);

  test('a privacy HIGH with no file outlives a change to another file when its run saved the collected findings under another name', () => {
    const b = branch(), out = path.join(b.root, 'run', 'p1'), collected = path.join(out, 'collected-findings.jsonl'), judged = path.join(out, 'judged.jsonl');
    b.ok('gstack-review-dispatch', 'pass', '--base', 'main', '--out', out, '--pass', 'p1', '--', '--gate-tagged', '0');
    const mf = path.join(out, 'pass-manifest.json'), m = staged(b, mf), first = m.readers.filter(r => r.file);
    expect(first.length).toBeGreaterThan(0);
    for (const [i, r] of first.entries()) {
      const who = ['--ledger', m.ledger, '--role', r.role ?? 'specialist', ...(r.name ? ['--name', r.name] : [])], reply = path.join(out, `reply-${i}.txt`);
      fs.writeFileSync(reply, `REVIEWED_TREE: ${checkoutTree(b.work)}\n\n${i ? 'NO FINDINGS' : '1. The projection discloses a private field. Severity: High'}\nRecommendation: ship because nothing blocks\n`);
      b.ok('gstack-review-dispatch', 'sent', ...who, '--sent', r.file!);
      b.ok('gstack-review-dispatch', 'collect', ...who, '--output', reply, '--merged', collected, '--manifest', mf);
    }
    expect(fs.existsSync(path.join(out, 'merged.jsonl'))).toBe(false);
    const found = fs.readFileSync(collected, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(found).toHaveLength(1);
    fs.writeFileSync(judged, `${JSON.stringify({ id: found[0].id, severity: 'HIGH', category: 'privacy', blocking: true })}\n`);
    b.ok('gstack-review-dispatch', 'judge', '--ledger', m.ledger, '--merged', collected, '--judged', judged);
    const id = `p1/${found[0].id}`;
    b.review([{ id: found[0].id, ledger_id: id, severity: 'HIGH', category: 'privacy', summary: found[0].raw, action: 'noted', blocking: false }]);
    expectRefused(b, id);
    b.commit('src/other.ts', 'export const other = 3;\n');
    b.newRun();
    b.review([], { recorded: true });
    expectRefused(b, id);
  }, 120_000);

  const listed = (b: Branch): string[] => (b.plan().earlier_open ?? []).map((f: Finding) => f.finding);
  /** One dispatched pass, both stages: its first reader reports `found`, each later one answers every earlier finding the plan lists. */
  function readPass(b: Branch, n: number, found: Finding | null, run = 'run', reply1 = JSON.stringify(found)): string {
    const earlier: string[] = found ? [] : listed(b);
    const out = path.join(b.root, run, `p${n}`), mf = path.join(out, 'pass-manifest.json'), judged = path.join(out, 'judged.jsonl');
    b.ok('gstack-review-dispatch', 'pass', '--base', 'main', '--out', out, '--pass', `p${n}`, '--', '--gate-tagged', '0');
    const { ledger, merged } = staged(b, mf), done = new Set<string>();
    const read = () => {
      for (const r of staged(b, mf).readers.filter(x => x.file && !done.has(x.reader))) {
        const who = ['--ledger', ledger, '--role', r.role ?? 'specialist', ...(r.name ? ['--name', r.name] : [])], reply = path.join(out, `reply-${done.size}.txt`), brief = fs.readFileSync(r.file!, 'utf8');
        for (const id of earlier) expect(brief).toContain(`\`${id}\``);
        fs.writeFileSync(reply, `REVIEWED_TREE: ${checkoutTree(b.work)}\n${earlier.map(id => `EARLIER_CLOSED: ${id} | untestable: it only shows on a live service | read src/app.ts:3, every row is kept\n`).join('')}\n${found && !done.size ? reply1 : 'NO FINDINGS'}\nRecommendation: ship because nothing else blocks\n`);
        b.ok('gstack-review-dispatch', 'sent', ...who, '--sent', r.file!);
        b.ok('gstack-review-dispatch', 'collect', ...who, '--output', reply, '--merged', merged, '--manifest', mf);
        for (const st of [['intent'], ['created', '--path', '1'], ['collected', '--output', reply]]) b.ok('gstack-review-dispatch', 'mark', '--manifest', mf, '--reader', r.reader, '--state', ...st);
        done.add(r.reader);
      }
    };
    read();
    b.ok('gstack-review-dispatch', 'stage', '--manifest', mf, '--stage', 'voices');
    read();
    if (!fs.existsSync(merged)) fs.writeFileSync(merged, '');
    const rows = fs.readFileSync(merged, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
    fs.writeFileSync(judged, rows.map(r => `${JSON.stringify({ ...found, id: r.id })}\n`).join(''));
    b.ok('gstack-review-dispatch', 'judge', '--ledger', ledger, '--merged', merged, '--judged', judged);
    b.ok('gstack-review-dispatch', 'verify', '--ledger', ledger, '--manifest', mf);
    return rows[0] ? `p${n}/${rows[0].id}` : '';
  }

  for (const [what, finding] of [['protected HIGH', raised(PRIVACY, 'HIGH')], ['MEDIUM note', note('src/app.ts:3:style')]] as const) {
    test(`a ${what} logged under a mistyped id never locks its branch: ${finding.blocking ? 'its answers ship with the review of its fix, and not before' : 'its answers ship at the same commit'}, or a clean full review of the next one does`, () => {
      for (const again of [false, true]) {
        const b = branch(), run = path.join(b.root, 'run'), id = readPass(b, 1, finding), wrong = id.replace(/#\d+$/, '#7');
        b.review([{ ledger_id: wrong, severity: finding.severity, category: finding.category, action: 'noted', blocking: false }]);
        const before = b.ship({ ledgers: run, refused: true });
        expect(before.written, before.err).toBe(false);
        expect(before.err).toContain(wrong);
        if (again) b.commit('src/app.ts', b.app('fixed'));
        const open = again ? listed(b).sort() : finding.blocking ? [wrong, PRIVACY] : [];
        if (again && finding.blocking) expect(open).toEqual([wrong, PRIVACY].sort());
        if (again) readPass(b, 2, null);
        const answer = (o: Finding, pass: number) => b.review(open.map(fingerprint => b.closed({ fingerprint, severity: finding.severity, ...(fingerprint === wrong ? {} : o) })), { pass });
        if (finding.blocking) {
          if (!again) {
            expect(() => answer({ ledger_id: id }, 2)).toThrow('REVIEW_ANSWER_UNPROVEN');
            b.commit('src/app.ts', b.app('fixed'));
            readPass(b, 2, null);
          }
          answer({}, 2);
          const unnamed = b.ship({ ledgers: run, refused: true });
          expect([unnamed.written, unnamed.err.includes(id)], unnamed.err).toEqual([false, true]);
        }
        answer({ ledger_id: id }, finding.blocking ? 3 : 2);
        const shipped = b.ship({ ledgers: run, refused: true });
        expect(shipped.written, `${again}: ${shipped.err}`).toBe(true);
      }
    }, 240_000);
  }

  const ordinary = raised(CORRECTNESS, 'CRITICAL'), minor = { ...ordinary, severity: 'INFORMATIONAL', blocking: false };
  const ruledNotes = (b: Branch) => b.ok('gstack-approvals', 'rulings').out.split('\n').filter(l => l.includes('Ruled note:')).join('\n');
  const rule = (b: Branch, finding: string) => b.ok('gstack-approvals', 'rule', '--finding', finding, '--head', b.head(), '--reason', 'bounded and reversible', '--words', 'ship it as a note', '--by', 'Pat Reviewer');
  for (const [how, row, by] of [
    ['a minor note', () => ({ ...minor, action: 'noted' }), 'reader'],
    ['a HIGH note', () => ({ ...minor, severity: 'HIGH', action: 'noted' }), 'owner'],
    ['minor and fixed', () => ({ ...minor, action: 'fixed' }), 'reader'],
    ['a minor note without its id', () => ({ ...minor, action: 'noted', ledger_id: undefined }), 'reader'],
  ] as Array<[string, () => Finding, 'reader' | 'owner']>) {
    test(`a critical the judge confirmed and its author logged as ${how} stays open until ${by === 'reader' ? 'a reviewer answers it' : 'its owner rules on it'}`, () => {
      const b = branch(), run = path.join(b.root, 'run'), id = readPass(b, 1, ordinary);
      b.review([{ ledger_id: id, ...row() }]);
      const before = b.ship({ ledgers: run, refused: true });
      expect([before.written, before.err.includes(CORRECTNESS)], before.err).toEqual([false, true]);
      expect(listed(b)).toEqual([CORRECTNESS]);
      if (by === 'owner') rule(b, CORRECTNESS);
      else {
        b.commit('src/app.ts', b.app('fixed'));
        expect(b.ship({ ledgers: run, refused: true }).written).toBe(false);
        expect(listed(b)).toEqual([CORRECTNESS]);
        readPass(b, 2, null);
        b.review([], { pass: 2 });
        if (how === 'a minor note without its id') {
          const unnamed = b.ship({ ledgers: run, refused: true });
          expect([unnamed.written, unnamed.err.includes(`unrecorded=1 (${id})`)], unnamed.err).toEqual([false, true]);
          b.review([{ ...b.closed(ordinary), ledger_id: id }], { pass: 2, asRead: true, skill: 'adversarial-review' });
        }
      }
      const shipped = b.ship({ ledgers: run, refused: true, body: ruledNotes(b) });
      expect(shipped.written, shipped.err).toBe(true);
    }, 240_000);
  }

  test('a confirmed critical its author logged as minor and confirmed fixed waits for the ruling on the id that row gave it', () => {
    const b = branch(), run = path.join(b.root, 'run'), id = readPass(b, 1, ordinary, 'run', '[CRITICAL] src/app.ts:3 the total drops the last row');
    b.review([{ ...b.closed(minor), blocking: false, ledger_id: id }], { asRead: true });
    expect(b.ship({ ledgers: run, refused: true }).written).toBe(false);
    expect(listed(b)).toEqual([`src/app.ts:3:${id}`]);
    rule(b, CORRECTNESS);
    const shipped = b.ship({ ledgers: run, refused: true, body: ruledNotes(b) });
    expect(shipped.written, shipped.err).toBe(true);
  }, 240_000);

  test('a ruling on another line a row gave a confirmed critical does not close it', () => {
    const b = branch(), id = readPass(b, 1, ordinary);
    b.review([{ ...note('src/app.ts:6:style', 'INFORMATIONAL'), ledger_id: id }]);
    rule(b, 'src/app.ts:6:style');
    const r = b.ship({ ledgers: path.join(b.root, 'run'), refused: true });
    expect([r.written, r.err.includes(CORRECTNESS)], r.err).toEqual([false, true]);
  }, 240_000);

  /** The row's finding with its fix confirmed, carrying `ledger_id` when one is given. */
  const confirms = (b: Branch, f: Finding, ledger_id?: string): Finding => ({ ...b.closed(f), ...(ledger_id ? { ledger_id } : {}) });

  test('a confirmation that carries an id from an earlier run settles its own finding, never the new one this run gave that id', () => {
    const b = branch(), fresh = raised('src/app.ts:6:performance', 'CRITICAL', { summary: 'line six drops a row' }), run = path.join(b.root, 'run2');
    const id = readPass(b, 1, critical);
    b.review([{ ...critical, ledger_id: id }]);
    b.commit('src/app.ts', b.app('fixed', 'broken'));
    b.newRun();
    expect(readPass(b, 1, fresh, 'run2')).toBe(id);
    b.review([confirms(b, critical, id)]);
    const lost = b.ship({ ledgers: run, refused: true });
    expect([lost.written, lost.err.includes('src/app.ts:6:performance'), lost.err.includes(PRIVACY)], lost.err).toEqual([false, true, false]);
    expect(listed(b)).toEqual(['src/app.ts:6:performance']);

    b.commit('src/app.ts', b.app('fixed', 'six'));
    readPass(b, 2, null, 'run2');
    b.review([confirms(b, critical, id), confirms(b, fresh, id)], { pass: 2 });
    const shipped = b.ship({ ledgers: run, refused: true });
    expect(shipped.written, shipped.err).toBe(true);
  }, 240_000);

  test('a confirmation still settles its finding when the fix moved its line, and one for a line the fix never moved it to does not', () => {
    const b = branch(), id = readPass(b, 1, critical), at = (line: number) => confirms(b, { ...critical, fingerprint: `src/app.ts:${line}:privacy`, line }, id);
    b.review([{ ...critical, ledger_id: id }]);
    b.commit('src/app.ts', `// moved down\n${b.app('fixed')}`);
    readPass(b, 2, null);
    const token = b.ok('gstack-review-log', '--start', 'review').out.trim().split('\n')[0]!;
    const elsewhere = b.bin('gstack-review-log', '--finish', token, JSON.stringify({ skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', status: 'clean', issues_found: 0, critical: 0, informational: 0, completed: true, converged: true, findings: [at(6)] }));
    expect([elsewhere.status, elsewhere.err.includes('nothing on record closes src/app.ts:6:privacy')], elsewhere.err).toEqual([1, true]);
    b.ok('gstack-review-log', '--cancel', token, '--reason', 'its row was refused; the review is logged again below');
    b.review([at(4)], { pass: 2, asRead: true });
    const shipped = b.ship({ ledgers: path.join(b.root, 'run'), refused: true });
    expect(shipped.written, shipped.err).toBe(true);
  }, 240_000);

  for (const [when, collected] of [['after its replies were collected', true], ['before any reply was collected', false]] as const) {
    test(`a review folder deleted ${when} ${collected ? 'keeps its critical open until a review answers it' : 'still lets a full review run and ship'}`, () => {
      const b = branch(), out = path.join(b.root, 'run', 'p1');
      b.ok('gstack-review-dispatch', 'pass', '--base', 'main', '--out', out, '--pass', 'p1', '--', '--gate-tagged', '0');
      const mf = path.join(out, 'pass-manifest.json'), m = staged(b, mf), first = m.readers.filter(r => r.file)[0]!;
      const who = ['--ledger', m.ledger, '--role', first.role ?? 'specialist', ...(first.name ? ['--name', first.name] : [])], reply = path.join(out, 'reply.txt');
      const { blocking: _b, action: _a, ...found } = critical;
      fs.writeFileSync(reply, `REVIEWED_TREE: ${checkoutTree(b.work)}\n\n${JSON.stringify(found)}\nRecommendation: hold because a private field is disclosed\n`);
      b.ok('gstack-review-dispatch', 'sent', ...who, '--sent', first.file!);
      if (collected) b.ok('gstack-review-dispatch', 'collect', ...who, '--output', reply, '--merged', m.merged, '--manifest', mf);
      fs.rmSync(path.join(b.root, 'run'), { recursive: true });

      const plan = JSON.parse(b.ok('gstack-review-plan', '--base', 'main', '--gate-tagged', '0', '--json').out);
      expect(plan.next.step).toBe('full');
      expect((plan.earlier_open ?? []).map((f: Finding) => f.finding)).toEqual(collected ? [PRIVACY] : []);
      b.commit('src/app.ts', b.app('fixed'));
      b.newRun();
      b.review([], { recorded: true });
      if (collected) {
        expectRefused(b, PRIVACY);
        b.review([b.closed(critical)], { pass: 2 });
      }
      expectShips(b);
    }, 180_000);
  }

  test('an interrupted review whose folder is gone never blocks the next full review, and one whose folder is still there does', () => {
    for (const bound of [false, true]) {
      const b = branch(), run = path.join(b.root, 'run'), out = path.join(run, 'p1');
      const pass = (dir: string) => b.bin('gstack-review-dispatch', 'pass', '--base', 'main', '--out', path.join(b.root, dir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0');
      b.ok('gstack-review-dispatch', 'pass', '--base', 'main', '--out', out, '--pass', 'p1', '--', '--gate-tagged', '0');
      const mf = path.join(out, 'pass-manifest.json'), m = staged(b, mf), token = b.ok('gstack-review-log', '--start', 'review').out.trim().split('\n')[0]!;
      if (bound) b.ok('gstack-review-dispatch', 'mark', '--manifest', mf, '--log-start', 'pass:review', '--token', token);
      else expect(pass('blocked').err).toContain('AMBIGUOUS_REVIEW_START');
      const first = m.readers.filter(r => r.file)[0]!, reply = path.join(b.root, 'reply.txt');
      const who = ['--ledger', m.ledger, '--role', first.role ?? 'specialist', ...(first.name ? ['--name', first.name] : [])];
      const { blocking: _b, action: _a, ...found } = critical;
      fs.writeFileSync(reply, `REVIEWED_TREE: ${checkoutTree(b.work)}\n\n${JSON.stringify(found)}\nRecommendation: hold because a private field is disclosed\n`);
      b.ok('gstack-review-dispatch', 'sent', ...who, '--sent', first.file!);
      b.ok('gstack-review-dispatch', 'collect', ...who, '--output', reply, '--merged', m.merged, '--manifest', mf);
      fs.rmSync(run, { recursive: true });
      const next = pass('again');
      expect(next.status, next.err).toBe(0);
      expect(next.out).toContain('NEXT: full');
      expect(next.out).toContain(`EARLIER_OPEN: ${PRIVACY}`);
      b.ok('gstack-review-log', '--start', 'review');
      expect(pass('third').err).toContain('AMBIGUOUS_REVIEW_START');
    }
  }, 180_000);

  test('the next review pass puts the open finding in its readers\' briefs', () => {
    const b = branch();
    b.review([critical]);
    b.commit('src/app.ts', b.app('fixed'));
    const out = path.join(b.root, 'p1');
    b.ok('gstack-review-dispatch', 'pass', '--base', 'main', '--out', out, '--pass', 'p1', '--', '--gate-tagged', '0');
    const rendered = staged(b, path.join(out, 'pass-manifest.json')).readers.filter(r => r.file);
    expect(rendered.length).toBeGreaterThan(0);
    for (const r of rendered) expect(fs.readFileSync(r.file!, 'utf8')).toContain(`\`${PRIVACY}\``);
  }, 120_000);
});
