/**
 * not-reviewed: the record of a change that shipped with no review because it can be undone (docs/review-policy.md#not-reviewed). Its receipt
 * is version 2, says these words and how to undo the change, and carries no review field, so nothing can read it as a review that found nothing.
 */
import type { ShipReceipt, ValidationError } from './headless-artifacts';

export const NOT_REVIEWED = 'NOT REVIEWED: can be undone';

export const isNotReviewed = (r: Pick<ShipReceipt, 'schema_version'> | undefined): boolean => r?.schema_version === 2;

/** The fields that say a review happened; a receipt that says none did carries none of them. */
const REVIEW_CLAIMS = ['review_loop', 'reviews', 'review_depth', 'review_targeted', 'outside_voice', 'cleared_by_trailer', 'cleared_by_review', 'review_exclude', 'review_exclude_fallback', 'docs_audit_read', 'carry'] as const;

/** Why a receipt cannot stand as a record of no review. */
export function notReviewedErrors(receipt: unknown): ValidationError[] {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return [];
  const r = receipt as Record<string, unknown>, claims = REVIEW_CLAIMS.filter(k => r[k] !== undefined);
  const error = (field: string, message: string): ValidationError[] => [{ code: 'RECEIPT_INVALID', path: `ship-receipt.${field}`, message }];
  if ((r.schema_version === 2) !== (r.review === NOT_REVIEWED)) return error('review', `a version 2 receipt, and only one, says ${JSON.stringify(NOT_REVIEWED)}`);
  if (r.schema_version !== 2) return [];
  if (typeof r.undo !== 'string' || !r.undo.trim()) return error('undo', `the receipt says ${NOT_REVIEWED} and does not say how to undo the change`);
  if (/[\x00-\x1f\x7f\u2028\u2029]/.test(r.undo)) return error('undo', 'how to undo the change has to fit on one line');
  return claims.length ? error(claims[0]!, `the receipt says ${NOT_REVIEWED} and also records a review (${claims.join(', ')})`) : [];
}

/** The serious findings a review loop counts: the ones it found, or the ones it has no outcome for when that is more. */
export const seriousFound = (loop?: ShipReceipt['review_loop']): number => Math.max(loop?.blocking_found ?? 0, loop?.unrecorded ?? 0);

/**
 * Whether a run in the pull request's history found something serious and does not say whether it was answered: a stop, a run with no
 * receipt yet, or a receipt an earlier gstack wrote, which could stand over an open finding. A receipt that lists its reviews was checked for those.
 */
export const isUnsettledRun = (r: { reviews?: number; status?: string; mark?: string; review_loop?: ShipReceipt['review_loop'] }): boolean =>
  (!!r.status || !!r.mark || !(Number.isInteger(r.reviews) && r.reviews! > 0)) && !(seriousFound(r.review_loop) <= 0);
