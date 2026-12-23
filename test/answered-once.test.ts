/**
 * A finding only about how the pull request's title or description is worded stops nothing: every reviewer is told to mark it that way, and one
 * that says the text gives away something private still blocks. And a later review's answer to a finding is never counted as another finding.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { VERDICT_ASK } from '../lib/review-brief';
import { findingBlocks } from '../lib/review-finding-state';
import { collect, ledgerBlockers, type LedgerBlocker } from '../lib/review-ledger';
import { summarizeReviewLoop } from '../lib/review-scope';
import { verifiedOutputs } from '../lib/ship-receipt-patch';
import { cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';

setDefaultTimeout(60_000);
const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

const SINCE = '2026-12-22T01:00:00Z';
const at = (min: number) => new Date(Date.parse(SINCE) + min * 60_000).toISOString();
const review = (min: number, pass: number, findings: object[]) => ({ skill: 'review', via: 'ship', timestamp: at(min), status: findings.length ? 'issues_found' : 'clean', review_scope: 'frozen', pass, findings });
const critical = (fingerprint: string, summary: string, more: object = {}) => ({ fingerprint, severity: 'CRITICAL', blocking: true, raised_by: 'outside-voice', action: 'open', summary, ...more });
const TOO_BROAD = '"in any shell command" is broader than the matching';

function writeReceipt(findings: object[]) {
  const repo = makeFixtureRepo({ prefix: 'answered-' });
  repos.push(repo);
  repo.git('checkout', '-qb', 'feat');
  const slug = runBin(repo, 'gstack-slug', ['--get', 'SLUG']).out.trim(), logDir = path.join(repo.home, 'projects', slug);
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, 'feat-reviews.jsonl'), JSON.stringify(review(0, 1, findings)) + '\n');
  const loop = path.join(repo.root, 'review-loop.json'), body = path.join(repo.root, 'body.md');
  expect(runBin(repo, 'gstack-review-scope', ['summary', '--since', SINCE, '--no-ledger', '--out', loop]).status).toBe(EXIT.ok);
  fs.writeFileSync(body, '## Summary\n');
  return runBin(repo, 'gstack-ship-receipt', ['write', '--pr', '42', '--base', 'main', '--session-kind', 'unattended', '--review-loop', '@' + loop, '--body', body]);
}

describe('a finding about the pull request text', () => {
  const TREE = 'a'.repeat(40);
  function blockersIn(reader: string, findings: string, count: number): LedgerBlocker[] {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'answered-ledger-')), ledger = path.join(dir, 'review-ledger.jsonl');
    try {
      fs.writeFileSync(ledger, '');
      collect(ledger, reader, `REVIEWED_TREE: ${TREE} /repo\nREVIEW_VERDICT: blocking=${count}\n\n${findings}\n\nRecommendation: merge\nVERDICT: FINDINGS\n`, path.join(dir, 'merged.jsonl'));
      return ledgerBlockers(ledger);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  const json = (severity: string, summary: string) => JSON.stringify({ severity, confidence: 8, path: 'pr-body.md', line: 16, category: 'cross-cutting', summary, specialist: 'cross-cutting' });

  test('every reviewer is told that wording never blocks and private text does', () => {
    expect(VERDICT_ASK).toContain("A finding only about how the pull request's title or description is worded never blocks, so mark it INFORMATIONAL or `Blocks: no`; one saying that text gives away a secret or anything private does.");
  });

  test('stops nothing when it is only about wording, and still stops the merge when the text gives something away', () => {
    expect(blockersIn('red-team', json('INFORMATIONAL', TOO_BROAD), 0)).toEqual([]);
    expect(blockersIn('outside-voice', `1. \`pr-body.md:16\` — ${TOO_BROAD}. Severity: High. Blocks: no`, 0)).toEqual([]);
    expect(blockersIn('red-team', json('CRITICAL', "It gives the patient's full name and home address"), 1)).toHaveLength(1);
    expect(blockersIn('outside-voice', '1. `pr-body.md:16` — The description contains a live session cookie. Severity: Critical. Blocks: yes', 1)).toHaveLength(1);
  });

  test('stops the receipt only when it gives something away', () => {
    const noted = writeReceipt([critical('pr-body.md:16:security', TOO_BROAD, { severity: 'INFORMATIONAL', blocking: false, action: 'noted' })]);
    expect(noted.status, noted.err).toBe(EXIT.ok);
    const leak = writeReceipt([critical('pr-body.md:16:security', 'The description publishes the confidential acquisition terms')]);
    expect(leak.status).toBe(EXIT.refused);
    expect(leak.err).toContain('RECEIPT_BLOCKER_OPEN');
  });

  test('gstack never decides from the words or the file name that a serious finding is only about wording', () => {
    for (const [at, summary] of [['PR description', 'It names the unreleased partner'], ['pr-body.md', 'It contains a live session cookie'], ['pr-title-check.ts', 'Shell command built from the title without quoting']])
      expect(findingBlocks({ path: at, line: 12, severity: 'CRITICAL', category: 'cross-cutting', summary }), at).toBe(true);
  });
});

describe('a later review\'s answer to a finding, by its fingerprint alone', () => {
  const FP = 'bin/sync:1127:data-loss';
  const raised = (id: string, more: object = {}) => critical(FP, 'It drops the row', { ledger_id: id, ...more });
  const answer = { fingerprint: FP, severity: 'CRITICAL', status: 'verified_closed' };
  const open = (id: string) => ({ id, fingerprint: FP });

  test('is not a second finding: one that was fixed stays fixed and is counted once', () => {
    const s = summarizeReviewLoop([review(0, 1, [raised('p1/reader#1', { action: 'fixed' })]), review(20, 2, [answer]), review(40, 3, [{ ...answer, action: 'closed' }])], SINCE);
    expect(s).toMatchObject({ passes: 3, blocking_found: 1, fixed: 1 });
    expect(s.unrecorded).toBeUndefined();
    expect(s.open).toBeUndefined();
  });

  test('raises nothing when the finding is from an earlier run', () => {
    const s = summarizeReviewLoop([review(0, 1, [answer])], SINCE);
    expect(s).toMatchObject({ blocking_found: 0, fixed: 0 });
    expect(s.unrecorded).toBeUndefined();
  });

  test('closes nothing by itself, in a row that lists its findings and in one that reads them from a file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'answered-file-')), file = path.join(dir, 'findings.jsonl');
    try {
      fs.writeFileSync(file, JSON.stringify(answer) + '\n');
      for (const more of [{}, { status_source: 'derived', findings_file: file, findings_from: file }]) {
        const s = summarizeReviewLoop([review(0, 1, [raised('p1/reader#1')]), { ...review(20, 2, [answer]), ...more }], SINCE);
        expect(s).toMatchObject({ blocking_found: 1, fixed: 0, open: [open('p1/reader#1')] });
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('never hides one raised again or raised by another reader, whichever is listed first', () => {
    const again = raised('p2/reader#1', { status: 'reopened' }), fixed = review(0, 1, [raised('p1/reader#1', { action: 'fixed' })]);
    for (const second of [[again, answer], [answer, again]]) expect(summarizeReviewLoop([fixed, review(20, 2, second)], SINCE).open).toEqual([open('p2/reader#1')]);
    const both = review(0, 1, [raised('p1/reader#1', { action: 'fixed' }), raised('p1/reader#2', { summary: 'It writes to the wrong tenant' })]);
    expect(summarizeReviewLoop([both, review(20, 2, [answer])], SINCE).open).toEqual([open('p1/reader#2')]);
    expect(summarizeReviewLoop([fixed, review(20, 2, [answer]), review(40, 3, [raised('p1/reader#1')])], SINCE).open).toEqual([open('p1/reader#1')]);
  });

  test('never stands in for a blocker in a reader\'s reply that no row recorded', () => {
    const s = summarizeReviewLoop([review(0, 1, []), review(20, 2, [answer])], SINCE, [[{ id: 'outside-voice#1', key: 'p1/outside-voice#1', locus: 'bin/sync:1127' }]]);
    expect(s).toMatchObject({ blocking_found: 1, fixed: 0, unrecorded: 1 });
  });

  test('is still counted when it says the finding is open, or can only be closed by a gate disposition', () => {
    expect(summarizeReviewLoop([review(0, 1, [{ ...answer, action: 'open' }])], SINCE)).toMatchObject({ blocking_found: 1, open: [FP] });
    expect(summarizeReviewLoop([review(0, 1, [{ ...answer, gate: 'RH1' }])], SINCE)).toMatchObject({ blocking_found: 1, open: [FP] });
  });
});

test('a rebuilt generated file counts only from a pregate record of the same tree', () => {
  const repo = makeFixtureRepo({ prefix: 'answered-' });
  repos.push(repo);
  fs.mkdirSync(path.join(repo.work, '.gstack'), { recursive: true });
  fs.writeFileSync(path.join(repo.work, '.gstack/generated.json'), JSON.stringify({ entries: [{ id: 'digest', command: 'node gen.js', outputs: ['generated/digest.md'] }] }));
  repo.git('add', '-f', '.gstack/generated.json');
  repo.git('commit', '-qm', 'Register the digest');
  repo.git('push', '-q', 'origin', 'HEAD:main');
  repo.git('fetch', '-q', 'origin', 'main');
  const label = `origin/main@${repo.git('rev-parse', '--short=12', 'origin/main')}:.gstack/generated.json`, file = path.join(repo.root, 'pregate.json'), tree = repo.git('rev-parse', 'HEAD^{tree}');
  fs.writeFileSync(file, JSON.stringify({ schema_version: 1, tool: 'gstack-pregate', tree, verdict: 'pass', checks: [{ id: 'regen', status: 'pass', proven: ['generated/digest.md'], inputs: { registry: label } }] }));
  expect(verifiedOutputs(repo.work, 'main', file)).toEqual(['generated/digest.md']);
  expect(verifiedOutputs(repo.work, 'main', file, process.env, tree)).toEqual(['generated/digest.md']);
  expect(verifiedOutputs(repo.work, 'main', file, process.env, 'b'.repeat(40))).toEqual([]);
});
