/**
 * A finding about the wording of a pull request's title or description is a note: it stops nothing and needs no ruling, unless it says the text
 * holds a secret or something private. And a finding a later review answered is not counted again under its other id.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { findingBlocks, isAuthorizedNonBlockingNote, rowOpenBlockers } from '../lib/review-finding-state';
import { ledgerBlockers } from '../lib/review-ledger';
import { summarizeReviewLoop } from '../lib/review-scope';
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

describe('a finding about the wording of the pull request text', () => {
  test('does not stop the receipt, whatever severity and category the reader gave it', () => {
    const w = writeReceipt([critical('pr-body-reviewed.md:16:security', TOO_BROAD)]);
    expect(w.err).not.toContain('RECEIPT_BLOCKER_OPEN');
    expect(w.status).toBe(EXIT.ok);
  });

  test('still stops the receipt when it says the text holds a secret or something private', () => {
    for (const [category, summary] of [['security', 'The description prints a live API key'], ['privacy', 'It names a customer'], ['wording', 'It shows a private email address']]) {
      const w = writeReceipt([critical(`pr-body.md:16:${category}`, summary!)]);
      expect(w.status, summary).toBe(EXIT.refused);
      expect(w.err, summary).toContain('RECEIPT_BLOCKER_OPEN');
    }
  });

  test('is recognised by its place, and by nothing else', () => {
    for (const p of ['pr-body.md', 'pr-text-now.md', 'PR description', 'pull request title', 'PR body']) {
      expect(findingBlocks(critical(`${p}:3:security`, TOO_BROAD)), p).toBe(false);
      expect(findingBlocks({ path: p, line: 3, severity: 'P0', category: 'security', summary: TOO_BROAD }), p).toBe(false);
    }
    for (const p of ['ship/sections/pr-body.md', 'lib/pr-body-shape.ts', 'CHANGELOG.md', 'changelog.d/x.md', 'docs/skills.md', 'pr-bodyguard.ts', 'src/a.ts']) expect(findingBlocks(critical(`${p}:3:security`, TOO_BROAD)), p).toBe(true);
    const saved = fs.mkdtempSync(path.join(os.tmpdir(), 'answered-text-')), copy = path.join(saved, 'pr-text-now.md');
    try {
      expect(findingBlocks(critical(`${copy}:3:security`, TOO_BROAD, { path: copy }))).toBe(false);
      fs.mkdirSync(path.join(saved, '.git'));
      expect(findingBlocks(critical(`${copy}:3:security`, TOO_BROAD, { path: copy }))).toBe(true);
    } finally { fs.rmSync(saved, { recursive: true, force: true }); }
    expect(findingBlocks(critical(`${copy}:3:security`, TOO_BROAD))).toBe(true);
    expect(findingBlocks(critical('src/a.ts:3:security', TOO_BROAD, { path: 'pr-body.md' }))).toBe(true);
    expect(findingBlocks(critical('pr-body.md:3:security', TOO_BROAD, { path: 'src/a.ts' }))).toBe(true);
    expect(findingBlocks(critical('pr-body.md:3:security', ''))).toBe(true);
    expect(findingBlocks(critical('pr-body.md:3:gate', TOO_BROAD, { gate: 'RH1' }))).toBe(true);
    expect(isAuthorizedNonBlockingNote(critical('pr-body.md:3:security', TOO_BROAD, { blocking: false, action: 'noted' }))).toBe(true);
    expect(rowOpenBlockers({ findings: [critical('pr-body.md:3:security', TOO_BROAD), critical('src/a.ts:3:security', 'x')] })).toEqual(['src/a.ts:3:security']);
  });

  test('counts as no blocker in the reader\'s saved reply either', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'answered-ledger-')), merged = path.join(dir, 'merged.jsonl'), ledger = path.join(dir, 'review-ledger.jsonl');
    try {
      const line = (n: number, p: string, summary: string) => ({ id: `outside-voice#${n}`, reader: 'outside-voice', label: 'CRITICAL', raw: JSON.stringify({ severity: 'CRITICAL', path: p, line: 16, category: 'security', summary }), output_sha256: 'x' });
      const lines = [line(1, 'pr-body.md', TOO_BROAD), line(2, 'pr-body.md', 'It prints a live token'), line(3, 'src/a.ts', TOO_BROAD)];
      fs.writeFileSync(merged, lines.map(l => JSON.stringify(l) + '\n').join(''));
      fs.writeFileSync(ledger, JSON.stringify({ event: 'output', reader: 'outside-voice', sha256: 'x', file: null, merged, ids: lines.map(l => l.id), review: true }) + '\n');
      expect(ledgerBlockers(ledger).map(b => b.id)).toEqual(['outside-voice#2', 'outside-voice#3']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('a finding a later review answered by its place alone', () => {
  const FP = 'bin/sync:1127:data-loss';
  const raised = (n: number, more: object = {}) => critical(FP, 'It drops the row', { ledger_id: `p1/reader#${n}`, ...more });
  const answer = { fingerprint: FP, severity: 'CRITICAL', status: 'verified_closed' };

  test('stays closed and is counted once, not as a second open blocker', () => {
    const s = summarizeReviewLoop([review(0, 1, [raised(1, { action: 'fixed' })]), review(20, 2, [answer]), review(40, 3, [answer])], SINCE);
    expect(s).toMatchObject({ passes: 3, blocking_found: 1, fixed: 1 });
    expect(s.unrecorded).toBeUndefined();
    expect(s.open).toBeUndefined();
  });

  test('closes under every id it was raised by, once one of them is recorded as fixed', () => {
    for (const ids of [[raised(1, { action: 'fixed' }), raised(2)], [raised(1), raised(2, { action: 'fixed' })]]) {
      const s = summarizeReviewLoop([review(0, 1, ids), review(20, 2, [answer])], SINCE);
      expect(s).toMatchObject({ blocking_found: 2, fixed: 2 });
      expect(s.unrecorded).toBeUndefined();
      expect(s.open).toBeUndefined();
    }
  });

  test('is not closed by the answer alone when nobody recorded a fix', () => {
    const s = summarizeReviewLoop([review(0, 1, [raised(1), raised(2)]), review(20, 2, [answer])], SINCE);
    expect(s).toMatchObject({ blocking_found: 2, open: [{ id: 'p1/reader#1', fingerprint: FP }, { id: 'p1/reader#2', fingerprint: FP }] });
  });

  test('raises nothing new when the finding is from an earlier run', () => {
    const s = summarizeReviewLoop([review(0, 1, [answer])], SINCE);
    expect(s.unrecorded).toBeUndefined();
    expect(s.open).toBeUndefined();
  });

  test('is open again when a later review raises it, and an answer to another finding closes nothing', () => {
    const again = summarizeReviewLoop([review(0, 1, [raised(1, { action: 'fixed' })]), review(20, 2, [answer]), review(40, 3, [raised(1)])], SINCE);
    expect(again.open).toEqual([{ id: 'p1/reader#1', fingerprint: FP }]);
    const other = summarizeReviewLoop([review(0, 1, [raised(1)]), review(20, 2, [{ ...answer, fingerprint: 'bin/sync:1:data-loss' }])], SINCE);
    expect(other.open).toEqual([{ id: 'p1/reader#1', fingerprint: FP }]);
  });

  test('stays open when only a gate disposition can close it', () => {
    const s = summarizeReviewLoop([review(0, 1, [raised(1, { gate: 'RH1' })]), review(20, 2, [answer])], SINCE);
    expect(s.open).toContainEqual({ id: 'p1/reader#1', fingerprint: FP });
  });
});
