/**
 * ready-review: what a READY note says about a head's reviewers. The reviewers' files stay on the machine that reviewed, and the queue
 * lands from another one, so `gstack-ship-queue ready` reads the branch's recorded review where it is and writes the result into the
 * note; every landing route then holds the pull request's receipt to it. The notes ref is public: only commits, counts, roles, model
 * names and hashes go in, never a reviewer's words, a file path or a machine name. Someone who can push to the ref can still write a
 * note by hand.
 */
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import type { ShipReceipt } from './headless-artifacts';
import { isNotReviewed, NOT_REVIEWED } from './not-reviewed';
import { recordedReviewProblem, recordedRunLedgers, sameReviewedPatch } from './recorded-review';
import { git } from './review-eligibility';
import { readLedger } from './review-ledger';
import type { RiskClass } from './review-risk';
import { checkStageTreeCarry } from './review-stage-carry';
import { receiptReviewers } from './ship-receipt-depth';
import { parseReviewLoop } from './ship-receipt';

const COUNTS = ['passes', 'blocking_found', 'fix_checks', 'ledgers_read'] as const;
type Counts = Partial<Record<(typeof COUNTS)[number], number>>;

export interface ReadyReview extends Counts {
  state: 'reviewed' | 'platform' | 'not_required' | 'not_reviewed';
  head: string; tree: string;
  /** Each reply that counted as a review: its role, the tree it read and its hash; the model when the ledger names one. */
  readers?: Array<{ role: string; tree: string; reply_sha256: string; model?: string }>;
  ledger_sha256?: string[];
}
/** The parts of a READY note a landing route reads for its review. */
interface ReadyNote { review?: ReadyReview; screen?: { choice: string; policy: string | null } }
interface Failure { code: 'QUEUE_NOT_READY' | 'QUEUE_RECEIPT_STALE'; message: string; fix: string }

const fixFor = (pr: string) => `run gstack-ship-queue ready --pr ${pr} again on the machine that holds this pull request's review files; if that machine is gone, run /gstack-ship again`;
const oldNoteFix = (pr: string, screen?: ReadyNote['screen']) => {
  const choice = screen?.choice === 'screen' ? `--screen${screen.policy === 'broad' ? ' --broad' : ''}` : '--no-screen';
  return `on the machine that reviewed the pull request, from its checkout, run gstack-ship-queue ready --pr ${pr} ${choice} with this same gstack build; it reads the review already on record, so nothing is reviewed again; if that machine is gone, run /gstack-ship again`;
};
const said = (c: Counts = {}) => COUNTS.map(k => `${k}=${c[k] ?? 0}`).join(' ');

function readersOf(ledgers: readonly string[]): NonNullable<ReadyReview['readers']> {
  return ledgers.flatMap(f => readLedger(f)).filter(e => e.event === 'output' && e.review === true && e.tree_ok !== false).map(e => {
    const role = String(e.reader).split(/[/#]/)[0]!;
    const model = (e.outside as { model?: unknown } | undefined)?.model;
    return {
      role: /^[a-z][a-z0-9-]{0,39}$/.test(role) ? role : 'reviewer', tree: String(e.tree).split(' ')[0]!, reply_sha256: String(e.sha256),
      ...(typeof model === 'string' && /^[a-z0-9-]+\/[A-Za-z0-9._:-]{1,80}$/.test(model) ? { model } : {}),
    };
  });
}

/** The line every queue command prints for a note's review. */
export const readyReviewLine = (r: ReadyReview): string => `READY_REVIEW: ${r.state}${r.state === 'reviewed' ? ` ${said(r)} readers=${r.readers?.length ?? 0}` : ''}`;

/**
 * The review `ready` writes into the note for `head`: read from the branch's own record by the check `gstack-ship-receipt write` runs.
 * The receipt may count fewer passes than the record holds, or name no reviewer run (an older gstack wrote it), never more. A checkout
 * with no record of the review keeps the note `prior` already holds for this head.
 */
export function readyReview(root: string, base: string, pr: string, receipt: ShipReceipt, head: string, prior?: () => ReadyNote | null): { review: ReadyReview } | { failure: Failure } {
  const refuse = (message: string, fix = fixFor(pr), code: Failure['code'] = 'QUEUE_NOT_READY') => ({ failure: { code, message, fix } });
  const tree = git(root, ['rev-parse', '--verify', `${head}^{tree}`]);
  if (isNotReviewed(receipt)) return recordedRunLedgers(root, base)
    ? refuse(`the receipt says ${NOT_REVIEWED}, but a review of it is on record`, 'finish that review where it started, then run gstack-ship-receipt write without --not-reviewed')
    : { review: { state: 'not_reviewed', head, tree } };
  const claim = receiptReviewers(root, `origin/${base}`, receipt, head);
  const platform = receipt.review_depth?.depth === 'platform';
  const unread: ReadyReview = { state: platform ? 'platform' : 'not_required', head, tree };
  const ledgers = recordedRunLedgers(root, base);
  if (!ledgers) {
    if (claim.note) return { review: unread };
    const kept = prior?.();
    if (kept?.review && !readyReviewFailure(pr, receipt, kept, head)) return { review: kept.review };
    return claim.problem ? refuse(claim.problem, fixFor(pr), 'QUEUE_RECEIPT_STALE') : refuse(`the receipt counts reviewers for #${pr}, but this machine has no record of that review`);
  }
  let counts: Counts | undefined;
  const at = (t: string) => `${t} ${fs.realpathSync(root)}`;
  const problem = recordedReviewProblem(root, base, {
    platform, declared: receipt.review_depth?.declared as readonly RiskClass[] | undefined, args: ['--legacy-unique-proof'],
    carries: recorded => checkStageTreeCarry({ workdir: root, base, head, recordedTree: at(recorded), expectedTree: at(tree), workdirClean: true }).ok
      || (!!receipt.carry && sameReviewedPatch(root, base, recorded, head)),
    onSummary: s => { counts = parseReviewLoop(s); },
  });
  if (problem) return refuse(problem, `fix what the review check names, then rerun gstack-ship-queue ready --pr ${pr}`);
  const review: ReadyReview = !counts ? unread : {
    state: 'reviewed', head, tree, ...Object.fromEntries(COUNTS.filter(k => counts?.[k]).map(k => [k, counts![k]])),
    readers: readersOf(ledgers), ledger_sha256: ledgers.map(f => createHash('sha256').update(fs.readFileSync(f)).digest('hex')),
  };
  const off = readyReviewFailure(pr, receipt, { review }, head);
  return off ? refuse(off.message, `rewrite the receipt with gstack-ship-receipt write and post it, then rerun gstack-ship-queue ready --pr ${pr}`) : { review };
}

/** Why the READY note's review does not back the receipt a landing route is about to merge on; undefined when it does. */
export function readyReviewFailure(pr: string, receipt: ShipReceipt, note: ReadyNote | null | undefined, head: string): Failure | undefined {
  const refuse = (message: string, fix = fixFor(pr)): Failure => ({ code: 'QUEUE_NOT_READY', message, fix });
  const noted = note?.review;
  if (!noted) return refuse(`the READY note for #${pr} at ${head.slice(0, 12)} does not say whether reviewers ran; an older gstack wrote it`, oldNoteFix(pr, note?.screen));
  if (noted.head !== head) return refuse(`the READY note for #${pr} records a review for ${String(noted.head).slice(0, 12)}, not ${head.slice(0, 12)}`);
  if (isNotReviewed(receipt) !== (noted.state === 'not_reviewed')) return refuse(`the READY note for #${pr} records ${noted.state}, which is not what the receipt says`);
  const loop = receipt.review_loop;
  if (noted.state === 'reviewed') {
    if (!noted.readers?.length || !noted.ledgers_read) return refuse(`the READY note for #${pr} says reviewers ran but names none`);
    if ((['passes', 'fix_checks'] as const).some(k => (loop?.[k] ?? 0) > (noted[k] ?? 0))) return refuse(`the receipt for #${pr} counts ${said(loop)}, more than the READY note recorded: ${said(noted)}`);
  } else if (loop?.ledgers_read) return refuse(`the receipt for #${pr} counts reviewers, but the READY note recorded ${noted.state}`);
}
