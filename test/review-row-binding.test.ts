/**
 * A finished review was refused as ambiguous because its rows named their passes by the id given to `--pass` (`ship-x-p1/outside-voice#1`)
 * while the summary names a pass by its folder (`p1`), and because the third pass folder was the second full review and was logged as pass 2.
 * A row is matched to the reply it answers when exactly one fits, by pass id or by folder; when two or none fit, the summary still refuses.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { appendEvent, collect, readJsonl, recordJudgment, recordSent, type MergedLine } from '../lib/review-ledger';
import { promptHash } from '../lib/review-brief-check';
import { readVoiceOpenBlockersAt } from '../lib/branch-review-starts';
import { unloggedPassFindings } from '../lib/review-finding-closure';
import { mislabeledFindings } from '../lib/logged-finding-category';
import { branchRoundsPath } from '../lib/branch-rounds-path';
import { cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';
import { readerAnswerRow } from './helpers/reviewer-answer';

setDefaultTimeout(60_000);
const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

const critical = (line: number, what = 'the fixture reads the wrong environment') => `[CRITICAL] [F-1] worker.ts:${line} — ${what}\nFix: set it.\nBlocks: yes\n`;
const closed = { severity: 'CRITICAL', disposition: 'fixed', status: 'verified_closed', evidence: { reproducer_type: 'test_case', reproducer_ref: 't', verification_receipt: 'passed' } };
const raised = (line: number, ledger_id?: string, cat = 'correctness') => ({ fingerprint: `worker.ts:${line}:${cat}`, severity: 'CRITICAL', blocking: true, raised_by: 'outside-voice', ...(ledger_id ? { ledger_id } : {}) });

function run() {
  const repo = makeFixtureRepo({ prefix: 'row-binding-' });
  repos.push(repo);
  repo.git('checkout', '-qb', 'feat');
  fs.writeFileSync(path.join(repo.work, 'worker.ts'), 'export const size = 0;\n'.repeat(40));
  repo.git('add', '.');
  repo.git('commit', '-qm', 'worker');
  const head = repo.git('rev-parse', 'HEAD'), tree = repo.git('rev-parse', 'HEAD^{tree}'), since = new Date(Date.now() - 2000).toISOString();
  const dir = path.join(repo.root, 'run'), rows: object[] = [];
  /** A pass folder: each reader's reply collected, then judged as labelled. `next: 'audit'` is a pass with only a hand-written reader, which leaves no output event. */
  const pass = (folder: string, passId: string, replies: Record<string, string>, next = 'full') => {
    const out = path.join(dir, folder), at = (f: string) => path.join(out, f), where = `${tree} ${repo.work}`;
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(at('merged.jsonl'), '');
    fs.writeFileSync(at('pass-manifest.json'), JSON.stringify({ version: 1, pass: passId, next, out, readers: Object.keys(replies).map(reader => ({ reader, role: reader, stage: 'specialists', state: 'collected' })), ...(next === 'audit' ? {} : { bound_head: head, bound_tree: tree }) }));
    if (next === 'audit') { appendEvent(at('review-ledger.jsonl'), { event: 'fetch-sweep', pass: passId, stage: 'specialists', verdict: 'clean', readers: ['audit/recheck'] }); return; }
    for (const [reader, reply] of Object.entries(replies)) {
      const brief = `Review ${where} as ${reader}.\n`, text = `REVIEWED_TREE: ${where}\n\n${reply}\n`;
      fs.writeFileSync(at(`${reader}.prompt.md`), brief);
      fs.writeFileSync(at(`${reader}.txt`), text);
      appendEvent(at('review-ledger.jsonl'), { event: 'rendered', reader, role: reader, pass: passId, file: at(`${reader}.prompt.md`), sha256: promptHash(brief), tree: where, workdir: repo.work });
      expect(recordSent(at('review-ledger.jsonl'), reader, brief).ok).toBe(true);
      collect(at('review-ledger.jsonl'), reader, text, at('merged.jsonl'), at(`${reader}.txt`), undefined, { ok: true, expected: where, reported: where, moved: false });
    }
    const merged = readJsonl<MergedLine>(at('merged.jsonl')), judged = merged.map(m => ({ id: m.id, severity: m.label }));
    fs.writeFileSync(at('judged.jsonl'), judged.map(j => JSON.stringify(j) + '\n').join(''));
    expect(recordJudgment(at('review-ledger.jsonl'), merged, judged, at('judged.jsonl'), at('merged.jsonl')).ok).toBe(true);
  };
  const log = (n: number, findings: object[], extra: object = {}) => {
    const clean = !findings.some((f: any) => f.action === 'open'), timestamp = new Date().toISOString();
    rows.push({ skill: 'review', via: 'ship', pass: n, review_scope: 'frozen', status: clean ? 'clean' : 'issues_found', completed: true, converged: clean, timestamp, commit: head.slice(0, 9), commit_full: head, tree,
      review_binding: { state: clean ? 'verified' : 'incomplete', start_wtree: tree, end_wtree: tree, started_at: timestamp }, findings, ...extra });
  };
  const summary = () => {
    const logs = path.join(repo.home, 'projects', runBin(repo, 'gstack-slug', ['--get', 'SLUG']).out.trim());
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(logs, 'feat-reviews.jsonl'), rows.map(r => JSON.stringify(r) + '\n').join(''));
    const r = runBin(repo, 'gstack-review-scope', ['summary', '--since', since, '--run', dir, '--base', 'main', '--json']);
    return { ...r, loop: JSON.parse(r.out || '{}') };
  };
  const answer = (id: string) => { rows.push(readerAnswerRow({ commit: head, tree, timestamp: new Date().toISOString() }, [id])); };
  return { repo, dir, head, tree, pass, log, answer, summary, at: (folder: string) => path.join(dir, folder) };
}
const voice = { skill: 'adversarial-review' };

describe('a row is matched to the one reply it answers', () => {
  // Value: protects=a finished review whose rows use the pass ids and whose folders count a recheck pass gets its receipt; fails_when=the
  //   summary only knows folder names and folder numbers; seam=bin/gstack-review-scope summary; no_claim=-
  test('findings logged by pass id, and a second full pass kept in p3 after a one-reader recheck, clear the summary', () => {
    const r = run();
    r.pass('p1', 'ship-x-p1', { 'specialist-batched': 'NO FINDINGS', 'outside-voice': critical(7) });
    r.log(1, [], { status: 'clean' });
    r.log(1, [{ ...raised(7, 'ship-x-p1/outside-voice#1', 'ship-x-p1/outside-voice#1'), action: 'open' }], voice);
    r.pass('p2', 'ship-x-p2', {}, 'audit');
    r.log(2, [{ ...closed, fingerprint: 'worker.ts:7:ship-x-p1/outside-voice#1' }], voice);
    r.pass('p3', 'ship-x-p3', { 'specialist-batched': 'NO FINDINGS' });
    r.log(2, [{ ...closed, fingerprint: 'worker.ts:7:ship-x-p1/outside-voice#1', ledger_id: 'p1/outside-voice#1' }]);
    const s = r.summary();
    expect(s.err).not.toContain('REVIEW_SCOPE_UNBOUND');
    expect(s.err).not.toContain('REVIEW_ROWS_MISSING');
    expect(s.status, s.err).toBe(EXIT.ok);
    expect(s.loop).toMatchObject({ passes: 2, blocking_found: 1, fixed: 1 });
  });

  // Value: protects=a finding still open under its pass id stays open and named as the log names it; fails_when=binding hides it or counts it
  //   twice; seam=summary; no_claim=-
  test('an open finding logged by pass id is one open finding, named as logged', () => {
    const r = run();
    r.pass('p1', 'ship-x-p1', { 'outside-voice': critical(7) });
    r.log(1, [{ ...raised(7, 'ship-x-p1/outside-voice#1'), action: 'open' }]);
    const s = r.summary();
    expect(s.err).not.toContain('REVIEW_SCOPE_UNBOUND');
    expect(s.loop).toMatchObject({ blocking_found: 1, open: [{ id: 'ship-x-p1/outside-voice#1', fingerprint: 'worker.ts:7:correctness' }] });
  });

  // Value: protects=the finding with the same number in another pass; fails_when=a close by pass id answers the other pass's finding;
  //   seam=summary; no_claim=-
  test('the same finding number in two passes: closing one leaves the other open', () => {
    const r = run();
    r.pass('p1', 'ship-x-p1', { 'outside-voice': critical(7) });
    r.log(1, [{ ...raised(7, 'ship-x-p1/outside-voice#1'), action: 'open' }]);
    r.pass('p2', 'ship-x-p2', { 'outside-voice': critical(9, 'the size is never checked') });
    r.answer('worker.ts:9:correctness');
    r.log(2, [{ ...closed, ...raised(9, 'ship-x-p2/outside-voice#1') }]);
    const s = r.summary();
    expect(s.err).not.toContain('REVIEW_SCOPE_UNBOUND');
    expect(s.loop).toMatchObject({ blocking_found: 2, fixed: 1, open: [{ id: 'ship-x-p1/outside-voice#1', fingerprint: 'worker.ts:7:correctness' }] });
  });

  // Value: protects=an id that fits two passes closes neither; fails_when=the first or the folder match wins; seam=summary; no_claim=-
  test('one pass is named what another was given as its id: the finding\'s line decides, and without it the summary refuses', () => {
    const r = run();
    r.pass('p1', 'ship-x-p1', { 'outside-voice': critical(7) });
    r.pass('p1-retry', 'p1', { 'outside-voice': critical(9, 'the size is never checked') });
    r.log(1, [{ ...closed, ...raised(9, 'p1/outside-voice#1') }]);
    expect(r.summary().loop).toMatchObject({ fixed: 1, unrecorded_ids: ['p1/outside-voice#1'] });
    const other = run();
    other.pass('p1', 'ship-x-p1', { 'outside-voice': critical(7) });
    other.pass('p1-retry', 'p1', { 'outside-voice': critical(9, 'the size is never checked') });
    other.log(1, [{ ...closed, ledger_id: 'p1/outside-voice#1' }], { scope: 'scoped' });
    const s = other.summary();
    expect(s.status).toBe(EXIT.refused);
    expect(s.err).toContain('REVIEW_SCOPE_UNBOUND: ledger_id p1/outside-voice#1: it could be p1-retry/outside-voice#1 or p1/outside-voice#1');
    expect(s.loop.unrecorded_ids).toEqual(['p1-retry/outside-voice#1', 'p1/outside-voice#1']);
  });

  // Value: protects=an id no pass of the run holds is refused; fails_when=a near match is accepted; seam=summary; no_claim=-
  test('a pass id or finding number no pass holds is still refused', () => {
    const r = run();
    r.pass('p1', 'ship-x-p1', { 'outside-voice': critical(7) });
    r.log(1, [{ ...raised(7, 'ship-y-p1/outside-voice#1'), action: 'open' }, { ...raised(7, 'ship-x-p1/outside-voice#2'), action: 'open' }]);
    const s = r.summary();
    expect(s.status).toBe(EXIT.refused);
    expect(s.err).toContain('ledger_id ship-y-p1/outside-voice#1: no dispatch ledger of this run collected it');
    expect(s.err).toContain('ledger_id ship-x-p1/outside-voice#2: no dispatch ledger of this run collected it');
  });

  // Value: protects=the id EARLIER_OPEN prints for a finding no row listed is one the summary accepts; fails_when=only a ledger_id is
  //   matched, so a second finding on the line leaves both unanswered; seam=unloggedPassFindings to summary; no_claim=-
  test('the id printed for an unlogged finding answers exactly that finding when a review logs it as printed', () => {
    const r = run(), two = `${critical(7)}\n${critical(7, 'the size is never checked').replace('F-1', 'F-2')}`;
    r.pass('p1', 'ship-x-p1', { 'outside-voice': two });
    const { rows } = unloggedPassFindings([{ pass_id: 'ship-x-p1', out: r.at('p1'), ledger: path.join(r.at('p1'), 'review-ledger.jsonl'), merged: path.join(r.at('p1'), 'merged.jsonl'), head: r.head, tree: r.tree, started_at: new Date().toISOString() }]);
    const printed = rows[0]!.findings.map((f: any) => f.fingerprint);
    expect(printed).toEqual(['worker.ts:7:ship-x-p1/outside-voice#1', 'worker.ts:7:ship-x-p1/outside-voice#2']);
    r.log(1, [{ ...closed, fingerprint: printed[1] }]);
    expect(r.summary().loop.unrecorded_ids).toEqual(['p1/outside-voice#1']);
    r.log(1, printed.map((fingerprint: string) => ({ ...closed, fingerprint })));
    const s = r.summary();
    expect(s.loop.unrecorded ?? 0).toBe(0);
    expect(s.err).not.toContain('REVIEW_SCOPE_UNBOUND');
  });

  // Value: protects=this run's finding from a close meant for an earlier run's, whose passes had the same ids; fails_when=an id read from a
  //   fingerprint is matched at another line; seam=summary; no_claim=-
  test('a printed id at another line is an earlier run\'s finding and closes nothing in this run', () => {
    const r = run();
    r.pass('p1', 'p1', { 'outside-voice': critical(7) });
    r.log(1, [{ ...closed, fingerprint: 'worker.ts:30:p1/outside-voice#1' }]);
    expect(r.summary().loop.unrecorded_ids).toEqual(['p1/outside-voice#1']);
  });
});

describe('a review row is matched to the one pass folder it logged', () => {
  const third = (log: (r: ReturnType<typeof run>) => void) => {
    const r = run();
    r.pass('p1', 'ship-x-p1', { 'specialist-batched': 'NO FINDINGS' });
    r.log(1, []);
    r.pass('p2', 'ship-x-p2', {}, 'audit');
    log(r);
    return r.summary();
  };
  const missing = (n: number) => `REVIEW_SCOPE_UNBOUND: pass ${n} (ledger p${n}): no review-log row`;
  const full = (r: ReturnType<typeof run>, n: number) => r.pass(`p${n}`, `ship-x-p${n}`, { 'specialist-batched': 'NO FINDINGS' });

  // Value: protects=each folder that no row logged is still reported; fails_when=a row is matched by number alone or counted for two folders;
  //   seam=summary; no_claim=-
  test('no row, a row for another commit, and one row for two folders are still refused', () => {
    expect(third(r => { r.log(2, [], voice); full(r, 3); }).err).toContain(missing(3));
    expect(third(r => { r.log(2, [], voice); full(r, 3); r.log(2, [], { commit_full: 'a'.repeat(40) }); }).err).toContain(missing(3));
    const both = third(r => { r.log(2, [], voice); full(r, 3); full(r, 4); r.log(2, []); });
    expect(both.err).toContain(missing(3));
    expect(both.err).toContain(missing(4));
    expect(both.status).toBe(EXIT.refused);
  });

  // Value: protects=a recheck whose reader's answers were never logged; fails_when=every audit-only folder is exempt; seam=summary; no_claim=-
  test('an audit-only pass that nothing logged is not passed over', () => {
    expect(third(r => { full(r, 3); r.log(2, []); }).err).toContain(missing(3));
    const lastWeek = { ...voice, timestamp: '2026-01-01T00:00:00.000Z', review_binding: { state: 'verified', start_wtree: 'b'.repeat(40), started_at: '2026-01-01T00:00:00.000Z' } };
    expect(third(r => { r.log(2, [], lastWeek); full(r, 3); r.log(2, []); }).err).toContain(missing(3));
  });

  // Value: protects=a row logged before the folder's pass began never backs it; fails_when=only the commit is compared; seam=summary; no_claim=-
  test('a review logged before the pass began does not log it', () => {
    expect(third(r => { r.log(2, [], voice); r.log(2, [], { timestamp: new Date(Date.now() - 1500).toISOString() }); full(r, 3); }).err).toContain(missing(3));
  });
});

// Value: protects=a finding lowered under its pass id is checked against its reply as one named by folder is; fails_when=the category check
//   knows only folder names; seam=mislabeledFindings; no_claim=-
test('the category check finds a finding named by its pass id', () => {
  const r = run();
  r.pass('p1', 'ship-x-p1', { 'outside-voice': `{"severity":"CRITICAL","path":"worker.ts","line":7,"category":"security","summary":"anyone can read the size"}` });
  const env = { ...process.env, ...r.repo.env, GSTACK_REVIEW_REPO: r.repo.work }, { file } = branchRoundsPath(r.repo.work, env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ rounds: [{ pass_id: 'ship-x-p1', out: r.at('p1'), started_at: new Date().toISOString() }] }));
  const note = (ledger_id: string) => mislabeledFindings([{ ledger_id, severity: 'INFORMATIONAL', category: 'style', action: 'noted', blocking: false }], env);
  expect(note('p1/outside-voice#1')).toHaveLength(1);
  expect(note('ship-x-p1/outside-voice#1')).toHaveLength(1);
  expect(note('ship-y-p1/outside-voice#1')).toHaveLength(0);
});

// Value: protects=a second opinion's finding logged by pass id closes when a review answers it by folder, and only it does; fails_when=the two
//   spellings are compared as text, or the number alone is; seam=readVoiceOpenBlockersAt; no_claim=-
test('a second opinion\'s finding logged by pass id closes with an answer by folder, not with one for another pass', () => {
  const r = run(), env = { ...process.env, ...r.repo.env }, { file } = branchRoundsPath(r.repo.work, env), log = path.join(r.repo.root, 'reviews.jsonl');
  const started_at = new Date(Date.now() - 1000).toISOString(), timestamp = new Date().toISOString();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ rounds: ['p1', 'p2'].map(p => ({ pass_id: `ship-x-${p}`, out: r.at(p), started_at })) }));
  const row = { via: 'ship', status: 'issues_found', timestamp, commit_full: r.head, tree: r.tree, completed: true, converged: true, review_binding: { state: 'verified', start_wtree: r.tree, end_wtree: r.tree, started_at: timestamp } };
  const openAfter = (ledger_id: string) => {
    fs.writeFileSync(log, [{ ...row, ...voice, pass: 1, findings: [{ ...raised(7, 'ship-x-p1/outside-voice#1'), action: 'open' }] }, { ...row, skill: 'review', pass: 2, findings: [{ ...closed, ...raised(7, ledger_id) }] }].map(x => JSON.stringify(x) + '\n').join(''));
    return readVoiceOpenBlockersAt(log, { head: r.head, tree: r.tree }, () => ({ head: r.head, tree: r.tree }), { stateRoot: r.repo.home, cwd: r.repo.work, base: 'main' }, env);
  };
  expect(openAfter('p1/outside-voice#1')).toEqual([]);
  expect(openAfter('ship-x-p1/outside-voice#1')).toEqual([]);
  expect(openAfter('p2/outside-voice#1')).toEqual(['worker.ts:7:correctness']);
  expect(openAfter('ship-x-p2/outside-voice#1')).toEqual(['worker.ts:7:correctness']);
});
