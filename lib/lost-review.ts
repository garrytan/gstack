/**
 * lost-review: a review whose run folder is gone can no longer be finished, logged or read, so nobody can say what it found. The owner
 * may ship one commit without it, with a `lost_review <review id>` approval. The id stands for that review and that commit together, so
 * the approval covers no other review and no later commit. Every finding on record stays open.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { canonicalPath } from './branch-review-starts';
import { inLetters } from './owner-hold-lift';
import { acceptedBy, isGstackActor } from './ruled-notes';

type ApprovalRow = { scope?: string; outcome?: string; by?: string; words?: string; words_by?: string; source?: string; recorded_at?: string };
type LostPass = { out?: string; ledger?: string; started_at: string };

export const LOST_REVIEW_SCOPE = /^\s*lost_review\b/;
const SCOPE_RE = /^lost_review[ :]+(review-[a-p]{12})$/i;

/** Whether nothing of the pass is left. A folder that lost only some of its files may still show a finding, so it is not lost. */
export const reviewIsGone = (pass: LostPass): boolean => !!pass.out && !fs.existsSync(pass.out) && !(pass.ledger && fs.existsSync(pass.ledger));

export const lostReviewId = (pass: LostPass, head: string): string =>
  `review-${inLetters(createHash('sha256').update([canonicalPath(path.resolve(pass.out ?? '')), pass.started_at, head.toLowerCase()].join('\n')).digest('hex').slice(0, 12))}`;

/** Why `by` may not ship a commit without a lost review, or undefined when they may. */
export function lostReviewRulerProblem(cwd: string, by: string, words: string): string | undefined {
  if (!by.trim() || isGstackActor(by)) return 'shipping without a lost review is the owner\'s call, so --by names who decided it, never gstack';
  if (!words.trim()) return 'shipping without a lost review needs --words <the owner\'s exact words>';
  return acceptedBy(cwd, by, words) && 'only a maintainer named in this repository\'s ship policy may ship without a lost review, so --by names that login (`Name (login)` works)';
}

/** The lost reviews the owner ruled on. A later rejection takes a ruling back. */
export function ruledLostReviews(cwd: string, rows: readonly ApprovalRow[]): ReadonlySet<string> {
  const newest = new Map<string, { at: number; ships: boolean }>();
  for (const row of rows) {
    const id = SCOPE_RE.exec((row.scope ?? '').trim())?.[1]?.toLowerCase(), at = Date.parse(row.recorded_at ?? '');
    if (!id || !/^(?:approved|rejected)$/.test(row.outcome ?? '')) continue;
    const ships = row.outcome === 'approved';
    if (ships && (!Number.isFinite(at) || row.words_by || /^autoplan:/i.test((row.source ?? '').trim()) || lostReviewRulerProblem(cwd, row.by ?? '', row.words ?? ''))) continue;
    const when = Number.isFinite(at) ? at : Infinity, last = newest.get(id);
    if (!last || when > last.at || (when === last.at && !ships)) newest.set(id, { at: when, ships });
  }
  return new Set([...newest].flatMap(([id, r]) => (r.ships ? [id] : [])));
}

/** The command the owner's answer is recorded with. */
export const lostReviewHint = (id: string, head: string, branch: string): string =>
  `if its files are gone for good, the owner can ship ${head.slice(0, 12)} without its result: gstack-approvals add --branch ${branch} --ask "Ship ${head.slice(0, 12)} without the result of ${id}?" --scope "lost_review ${id}" --words "<the owner's exact words>" --by "<the owner's name (login)>" --outcome approved`;
