/**
 * reader-answer: what a dispatched reviewer said about the earlier findings its brief listed (earlierOpenText, lib/review-brief.ts).
 *
 * When gstack-review-dispatch saves a reply it appends the reply's `EARLIER_CLOSED: <id> | <proof>` lines to the branch's review log as one
 * `reader-answer` row, bound to the commit the reader proved it read. lib/review-finding-closure.ts reads those rows, so nobody retypes an
 * answer, and gstack-review-log refuses a row that calls a finding verified_closed when no such answer stands behind it.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Env } from './approval-record';
import { branchRoundsPath } from './branch-rounds-path';
import { stampToolProvenance } from './lab-provenance';
import { isWorkdirClean } from './review-stages-validate';
import { spawnSync } from './spawn-sync';

export const READER_ANSWER = 'reader-answer';
const LINE = /^[\s>*+-]*[`*_]*EARLIER_CLOSED:[`*_]*\s*(.+?)\s+\|\s+(.*\S)\s*$/;
const bare = (id: string): string => id.trim().replace(/^(`|\*\*)(.*)\1$/, '$2').replace(/^<(.*)>$/, '$1').trim().replace(/\s+/g, ' ');

/** What a citation's factual reader writes to confirm its finding (lib/review-citation.ts). It names the finding by its ledger id, not its fingerprint. */
const CITATION = /^CITATION_RESOLVED: (\S+) ([0-9a-f]{40,64}) \S+\s*$/;

export function answersIn(reply: string): Array<{ finding: string; proof: string; ledger_id?: string }> {
  const answers = reply.split(/\r?\n/).flatMap(line => {
    const m = LINE.exec(line), cited = CITATION.exec(line);
    if (cited) return [{ finding: cited[1]!, ledger_id: cited[1]!, proof: `the text at ${cited[2]!.slice(0, 12)} matches its source` }];
    return m && bare(m[1]!) ? [{ finding: bare(m[1]!), proof: m[2]!.replace(/`+$/, '') }] : [];
  });
  return [...new Map(answers.map(a => [a.finding, a])).values()];
}

/** Record what `reader`'s saved reply answered at `tree` (`<tree sha> <checkout>`, as the reply proved it); returns the line to print, or '' when it answered nothing. */
export function recordReaderAnswers(root: string, env: Env, o: { reader: string; reply: string; tree: string; output: string }): string {
  const answers = answersIn(o.reply);
  if (!answers.length) return '';
  const ids = answers.map(a => a.finding).join(', '), tree = o.tree.split(' ')[0]!.toLowerCase();
  const log = spawnSync('git', ['log', '-200', '--format=%H %T'], { cwd: root, encoding: 'utf8', timeout: 30_000 });
  const commit = (log.stdout ?? '').split('\n').find(l => l.endsWith(` ${tree}`))?.split(' ')[0];
  if (!commit || !isWorkdirClean(root)) {
    return `EARLIER_ANSWER_NOT_RECORDED: reader=${o.reader} ids=${ids} (${commit ? 'the checkout has uncommitted changes' : 'no recent commit of this branch holds the tree it read'}, so nobody can tell which code it answered for; commit, then ask a reader again)\n`;
  }
  const loc = branchRoundsPath(root, env);
  fs.mkdirSync(path.dirname(loc.reviewLog), { recursive: true });
  fs.appendFileSync(loc.reviewLog, `${JSON.stringify({
    skill: READER_ANSWER, reader: o.reader, timestamp: new Date().toISOString(), commit: commit.slice(0, 7), commit_full: commit, tree,
    output: path.resolve(o.output), output_sha256: createHash('sha256').update(o.reply).digest('hex'),
    logged_branch_id: createHash('sha256').update(loc.branch).digest('hex'), ...stampToolProvenance(env),
    findings: answers.map(a => ({ fingerprint: a.finding, ...(a.ledger_id ? { ledger_id: a.ledger_id } : {}), status: 'verified_closed', evidence: { revision_sha: commit, reproducer_type: 'trace_or_diff_proof', reproducer_ref: a.finding, verification_receipt: `${o.reader}: ${a.proof}` } })),
  })}\n`, { mode: 0o600 });
  return `EARLIER_ANSWERED: reader=${o.reader} commit=${commit.slice(0, 12)} ids=${ids}\n`;
}
