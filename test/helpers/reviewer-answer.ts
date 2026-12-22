/** Save, through the real collect command, the reply of a reader that answered earlier findings by id on the checked-out commit. */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { READER_ANSWER } from '../../lib/reader-answer';
import { checkoutTree } from '../../lib/review-brief';
import { runScriptSync } from '../../lib/script-invocation';
import { resolveStateRoot } from '../../lib/state-root';

/** The fixture's checkout and its own state root; without one the reply would land in the developer's state. */
export interface AnsweringRepo { work?: string; dir?: string; env?: Record<string, string | undefined>; state?: string }

export function saveReaderAnswers(repo: AnsweringRepo, ids: readonly string[], proof = 'untestable: a canned reply has no test to run | read the fixed code'): string {
  if (!repo.env && !repo.state) throw new Error('saveReaderAnswers needs the fixture state root');
  const env = { ...process.env, ...(repo.env ?? { GSTACK_STATE_ROOT: repo.state, GSTACK_HOME: repo.state }) } as Record<string, string>;
  const work = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: repo.work ?? repo.dir, encoding: 'utf8', timeout: 30_000 }).stdout.trim();
  const replies = path.join(resolveStateRoot(env), 'reader-replies');
  fs.mkdirSync(replies, { recursive: true });
  const out = fs.mkdtempSync(path.join(replies, 'r-')), tree = checkoutTree(work), file = (name: string) => path.join(out, name);
  const reader = 'adversarial-native';
  fs.writeFileSync(file('review-ledger.jsonl'), `${JSON.stringify({ event: 'rendered', reader, role: reader, name: null, sha256: '0'.repeat(64), workdir: work, tree, verdict: 1, at: new Date().toISOString() })}\n`);
  fs.writeFileSync(file('reply.txt'), `REVIEWED_TREE: ${tree}\nREVIEW_VERDICT: blocking=0\n\n${ids.map(id => `EARLIER_CLOSED: ${id} | ${proof}`).join('\n')}\n\nNO FINDINGS\nRecommendation: approve because the diff is sound.\n`);
  const r = runScriptSync(path.resolve(import.meta.dir, '../../bin/gstack-review-dispatch'), ['collect', '--ledger', file('review-ledger.jsonl'), '--role', reader, '--output', file('reply.txt'), '--merged', file('merged.jsonl')], { cwd: work, env, encoding: 'utf8', timeout: 60_000 });
  if (r.status !== 0) throw new Error(`collect: ${r.stdout}${r.stderr}`);
  return String(r.stdout);
}

/** The row a review logs for an earlier finding once a reader's saved reply has answered it. */
export function answeredByReviewer<T extends { fingerprint?: string; id?: string }>(repo: AnsweringRepo, finding: T) {
  saveReaderAnswers(repo, [finding.fingerprint ?? finding.id!]);
  return confirmed(finding);
}

/** Save a reply that answers every finding a row is about to record as verified_closed, as the reader behind that row would have. */
export function answerClaims(repo: AnsweringRepo, findings: unknown): void {
  const ids = (Array.isArray(findings) ? findings : []).filter(f => f?.status === 'verified_closed').map(f => String(f.fingerprint ?? f.id));
  if (ids.length) saveReaderAnswers(repo, [...new Set(ids)]);
}

/** The row `collect` writes, for a test that writes the whole review log itself. */
export const readerAnswerRow = (at: { commit: string; tree: string; timestamp: string }, ids: readonly string[]) => ({
  skill: READER_ANSWER, reader: 'adversarial-native', timestamp: at.timestamp, commit: at.commit.slice(0, 7), commit_full: at.commit, tree: at.tree,
  findings: ids.map(fingerprint => ({ fingerprint, untestable: 'a canned reply has no test to run', status: 'verified_closed', evidence: { revision_sha: at.commit, reproducer_type: 'trace_or_diff_proof', reproducer_ref: fingerprint, verification_receipt: 'adversarial-native: read the fixed code' } })),
});

/** The finding a review row records once a reader has answered it. */
export const confirmed = <T extends { fingerprint?: string; id?: string }>(finding: T) => ({
  ...finding, action: undefined, disposition: 'fixed', status: 'verified_closed',
  evidence: { reproducer_type: 'trace_or_diff_proof', reproducer_ref: finding.fingerprint ?? finding.id, verification_receipt: 'reviewer: read the fixed code' },
});
