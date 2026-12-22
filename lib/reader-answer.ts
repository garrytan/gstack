/**
 * reader-answer: what a dispatched reviewer said about the earlier findings its brief listed (earlierOpenText, lib/review-brief.ts).
 *
 * When gstack-review-dispatch saves a reply it appends the reply's `EARLIER_CLOSED: <id> | untestable: <why> | <proof>` and
 * `EARLIER_CLOSED: <id> | not a bug | <proof>` lines to the branch's review log as one `reader-answer` row, bound to the commit the reader
 * proved it read. lib/review-finding-closure.ts reads those rows, so nobody retypes an answer, and gstack-review-log refuses a row that calls
 * a finding verified_closed when nothing stands behind it.
 *
 * A reply gstack cannot accept (it read other code, or says nothing readable) becomes an `unaccepted-answer` row: each blocking finding in it
 * is open like any other, and one with none is an open item itself until the same reviewer role gives an answer gstack accepts.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Env } from './approval-record';
import { branchRoundsPath } from './branch-rounds-path';
import { isAuthoritativeForChannel, stampToolProvenance } from './lab-provenance';
import { parseReply, rank } from './review-ledger';
import { findingBlocks } from './review-finding-state';
import { isWorkdirClean } from './review-stages-validate';
import { spawnSync } from './spawn-sync';

export const READER_ANSWER = 'reader-answer';
export const UNACCEPTED_ANSWER = 'unaccepted-answer';
const LINE = /^[\s>*+-]*[`*_]*EARLIER_CLOSED:[`*_]*\s*(.+?)\s+\|\s+(.*\S)\s*$/;
const bare = (id: string): string => id.trim().replace(/^(`|\*\*)(.*)\1$/, '$2').replace(/^<(.*)>$/, '$1').trim().replace(/\s+/g, ' ');

/** What a citation's factual reader writes to confirm its finding (lib/review-citation.ts). It names the finding by its ledger id, not its fingerprint. */
const CITATION = /^CITATION_RESOLVED: (\S+) ([0-9a-f]{40,64}) \S+\s*$/;

const REASON_ASKED_FROM = Date.parse('2026-12-23T03:00:00Z');
/**
 * Whether a saved answer says why no test can show the fix. One without the reason counts only when gstack saved it before it began to ask.
 * Whoever logs a review row types its timestamp, so the start gstack recorded for that review has to be earlier too; with no recorded time it never counts.
 */
export function givesReason(row: Record<string, any>, said: { untestable?: unknown }): boolean {
  if (said.untestable !== undefined) return typeof said.untestable === 'string' && said.untestable.trim() !== '';
  return [row.timestamp, ...(row.skill === READER_ANSWER ? [] : [row.review_binding?.started_at])].every(t => Date.parse(String(t ?? '')) < REASON_ASKED_FROM);
}

/** `untestable`: why no regression test can show the fix; '' when the reader gave no reason, which closes nothing. `not_a_bug`: the reader's reason the finding was wrong, which closes nothing by itself; a test that passes on both sides does. */
interface Answer { finding: string; proof: string; ledger_id?: string; untestable: string; not_a_bug?: string }
const FORM = /^(?:untestable:\s*(.*?)|(not a bug))\s*(?:\|\s*(.*\S))?\s*$/i;

export function answersIn(reply: string): Answer[] {
  const answers = reply.split(/\r?\n/).flatMap((line): Answer[] => {
    const m = LINE.exec(line), cited = CITATION.exec(line);
    if (cited) return [{ finding: cited[1]!, ledger_id: cited[1]!, proof: `the text at ${cited[2]!.slice(0, 12)} matches its source`, untestable: 'a citation is checked against its source' }];
    if (!m || !bare(m[1]!)) return [];
    const said = m[2]!.replace(/`+$/, ''), form = FORM.exec(said), proof = form?.[3] ?? (form ? form[1] ?? '' : said);
    return [{ finding: bare(m[1]!), proof: proof || said, untestable: form?.[1] ?? '', ...(form?.[2] ? { not_a_bug: form[3] ?? '' } : {}) }];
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
  append(root, env, {
    skill: READER_ANSWER, reader: o.reader, timestamp: new Date().toISOString(), commit: commit.slice(0, 7), commit_full: commit, tree,
    output: path.resolve(o.output), output_sha256: createHash('sha256').update(o.reply).digest('hex'),
    findings: answers.map(a => ({ fingerprint: a.finding, ...(a.ledger_id ? { ledger_id: a.ledger_id } : {}), untestable: a.untestable, ...(a.not_a_bug === undefined ? {} : { not_a_bug: a.not_a_bug }), status: 'verified_closed', evidence: { revision_sha: commit, reproducer_type: 'trace_or_diff_proof', reproducer_ref: a.finding, verification_receipt: `${o.reader}: ${a.proof}` } })),
  });
  const needTest = answers.filter(a => !a.untestable && a.not_a_bug === undefined).map(a => a.finding), wrong = answers.filter(a => a.not_a_bug !== undefined).map(a => a.finding);
  return `EARLIER_ANSWERED: reader=${o.reader} commit=${commit.slice(0, 12)} ids=${ids}\n${needTest.length ? `EARLIER_NEEDS_TEST: ${needTest.join(', ')} (the reader gave no reason a test cannot show the fix, so only a regression test closes it: gstack-review-log --fixed <id> --test <file>)\n` : ''}${wrong.length ? `EARLIER_NEEDS_TEST: ${wrong.join(', ')} (the reader says it was not a bug; a test that passes on both sides closes it: gstack-review-log --not-a-bug <id> --test <file>)\n` : ''}`;
}

/** The checkout's commit whose tree the reply says it read, else HEAD. */
function commitRead(root: string, tree: string): { commit: string; tree: string } | undefined {
  const rows = String(spawnSync('git', ['log', '-200', '--format=%H %T'], { cwd: root, encoding: 'utf8', timeout: 30_000 }).stdout ?? '').split('\n').map(l => l.split(' '));
  const [commit, own] = rows.find(([, t]) => t && t === tree) ?? rows[0] ?? [];
  return commit && own ? { commit, tree: own } : undefined;
}

/** Put a saved reply gstack could not accept on the branch's open list; returns the line to print. */
export function recordUnacceptedAnswer(root: string, env: Env, o: { reader: string; role: string; reply: string; reported?: string; output: string; why: string }): string {
  const at = commitRead(root, (o.reported ?? '').split(' ')[0]!.toLowerCase());
  if (!at || !o.reply.trim()) return '';
  const row = {
    skill: UNACCEPTED_ANSWER, reader: o.reader, role: o.role, why: o.why, timestamp: new Date().toISOString(), commit: at.commit.slice(0, 7), commit_full: at.commit, tree: at.tree,
    output: path.resolve(o.output), output_sha256: createHash('sha256').update(o.reply).digest('hex'),
    blocking: parseReply(o.reader, o.reply).findings.filter(f => (rank(f.label) ?? 0) >= 4 || findingBlocks(asObject(f.raw))).map(f => ({ severity: f.label, raw: f.raw.slice(0, 2000) })),
  };
  append(root, env, row);
  return `UNACCEPTED_ANSWER_OPEN: reader=${o.reader} ids=${unacceptedFindings(row).map(f => f.fingerprint).join(', ')} (${o.why}; ${row.blocking.length ? 'what it reported stays open' : `stays open until a ${o.role} answer is accepted`}, docs/review-policy.md#what-closes-a-finding)\n`;
}

/** Note that `role` has now given an answer gstack accepts, when an earlier one is still on the open list. */
export function clearUnacceptedAnswer(root: string, env: Env, role: string, reader: string): void {
  let log = '';
  try { log = fs.readFileSync(branchRoundsPath(root, env).reviewLog, 'utf8'); } catch { return; }
  const last = log.split('\n').flatMap(l => { try { const r = JSON.parse(l); return r?.skill === UNACCEPTED_ANSWER && r.role === role && isAuthoritativeForChannel(r, env) ? [r] : []; } catch { return []; } }).at(-1);
  if (last && !last.accepted) append(root, env, { skill: UNACCEPTED_ANSWER, reader, role, accepted: true, timestamp: new Date().toISOString() });
}

const asObject = (raw: string): Record<string, any> => { try { const f = JSON.parse(raw); return f && typeof f === 'object' && !Array.isArray(f) ? f : {}; } catch { return {}; } };

/** What an `unaccepted-answer` row leaves open: its blocking findings, or the reply itself when it states none. */
export function unacceptedFindings(row: Record<string, any>): Array<Record<string, any> & { fingerprint: string }> {
  if (row.accepted) return [];
  const id = `unaccepted-answer:${row.role}@${String(row.output_sha256).slice(0, 12)}`, open = { blocking: true, action: 'open' };
  const said = (Array.isArray(row.blocking) ? row.blocking : []).map((b: Record<string, any>, i: number) => {
    const f = asObject(b.raw);
    const own = typeof f.path === 'string' && Number.isInteger(f.line) && typeof f.category === 'string' ? `${f.path.replace(/^\.\//, '')}:${f.line}:${f.category}` : '';
    return { ...f, status: undefined, disposition: undefined, fingerprint: own || `${id}/${i + 1}`, severity: String(b.severity), summary: typeof f.summary === 'string' ? f.summary : String(b.raw).slice(0, 400), ...open };
  });
  return said.length ? said : [{ fingerprint: id, severity: 'unclassified', summary: `gstack could not accept the ${row.role} reviewer's saved answer (${row.why}); read ${path.basename(String(row.output))}`, unreadable: true, ...open }];
}

function append(root: string, env: Env, row: Record<string, unknown>): void {
  const loc = branchRoundsPath(root, env);
  fs.mkdirSync(path.dirname(loc.reviewLog), { recursive: true });
  fs.appendFileSync(loc.reviewLog, `${JSON.stringify({ ...row, logged_branch_id: createHash('sha256').update(loc.branch).digest('hex'), ...stampToolProvenance(env) })}\n`, { mode: 0o600 });
}
