/**
 * An owner's `ship_hold <hold id>` approval lifts the one typed hold it names. Records stay as they are on disk and in the
 * pull request; readers see a lifted hold as the plain stop it was typed on, so open findings and gstack's own stops still count.
 */
import { createHash } from 'node:crypto';
import { isGstackActor } from './ruled-notes';
import { activeRejectedShipHolds, isPermanentStopLock, isShippingHoldScope, isTypedStop, type ApprovalHoldRowLike } from './review-stop-policy';
import { RUNS_RE } from './ship-receipt';

type StopLike = { run?: string; head?: string; at?: string; mark?: string; source?: string; reason?: string; explicit_human_stop?: true };
export type LiftedHolds = ReadonlyMap<string, number>;

export const MARKER_RE = /^Owner hold, set \S+\. See the machine that set it \((hold-[0-9a-p]{12})\)$/;
const SCOPE_RE = /^ship_hold[ :]+(hold-[0-9a-p]{12})$/i;

/** Letters for digits: a mostly numeric id reads as a phone number, and the approval naming it would be refused. */
export const inLetters = (id: string): string => id.toLowerCase().replace(/\d/g, d => 'ghijklmnop'[Number(d)]!);
const idOf = (seed: string): string => inLetters(`hold-${createHash('sha256').update(seed).digest('hex').slice(0, 12)}`);

/** The same on every machine: the local stop and its marker share the run, commit and time, and a copied marker names the hold it came from. */
export const holdId = (h: StopLike): string => inLetters(MARKER_RE.exec(h.reason ?? '')?.[1] ?? '')
  || idOf([h.run ?? '', (h.head ?? '').toLowerCase(), h.at ?? ''].join('\n'));

/** The run a rejected `ship_hold` approval's marker names. Its record is the approval, so other machines read the marker and never save it. */
export const REJECTION_RUN = 'owner-rejection';
export const rejectionHoldId = (approvalId: string): string => idOf(approvalId);

/** This machine's rejected `ship_hold` approvals: the ones that still hold, and the ids of those the owner has since approved. */
export function shipHoldRejections(rows: readonly ApprovalHoldRowLike[]) {
  const active = activeRejectedShipHolds(rows, by => !isGstackActor(by));
  const cleared = rows.filter(r => r.outcome === 'rejected' && isShippingHoldScope(r.scope ?? '') && !active.some(a => a.id === r.id)).map(r => rejectionHoldId(r.id));
  return { active, cleared };
}

const typed = (s: StopLike): boolean => isTypedStop({ ...s, source: s.source ?? s.mark });

/** Each named hold's newest approval, under the rules a rejected ship_hold is cleared by. A later rejection of the same hold takes it back. */
export function liftedHolds(rows: readonly ApprovalHoldRowLike[]): LiftedHolds {
  const lifted = new Map<string, number>(), refused = new Map<string, number>();
  for (const row of rows) {
    const id = inLetters(SCOPE_RE.exec((row.scope ?? '').trim())?.[1] ?? ''), at = Date.parse(row.recorded_at ?? '');
    if (!id) continue;
    if (row.outcome === 'rejected') { refused.set(id, Math.max(refused.get(id) ?? 0, Number.isFinite(at) ? at : Infinity)); continue; }
    if (row.outcome !== 'approved' || !Number.isFinite(at) || !row.by?.trim() || isGstackActor(row.by.trim()) || !row.words?.trim() || row.words_by || /^autoplan:/i.test((row.source ?? '').trim())) continue;
    lifted.set(id, Math.max(lifted.get(id) ?? 0, at));
  }
  for (const [id, at] of refused) if (at >= (lifted.get(id) ?? 0)) lifted.delete(id);
  for (const id of shipHoldRejections(rows).cleared) lifted.set(id, Infinity);
  return lifted;
}

export function withoutLiftedHold<S extends StopLike>(stop: S, lifted: LiftedHolds): S {
  if (!lifted.size || !typed(stop)) return stop;
  const at = Date.parse(stop.at ?? '');
  if (!Number.isFinite(at) || !((lifted.get(holdId(stop)) ?? 0) > at)) return stop;
  const { explicit_human_stop: _, ...rest } = stop;
  return { ...rest, reason: isPermanentStopLock({ source: 'cap-refusal', reason: stop.reason }) ? stop.reason : 'PR_ROUND_CAP' } as S;
}

export function bodyWithoutLiftedHolds(body: string, lifted: LiftedHolds): string {
  if (!lifted.size) return body;
  return body.replace(RUNS_RE, block => block.split('\n').map(line => {
    try { const r = JSON.parse(line) as StopLike; return r?.mark === 'stop' ? JSON.stringify(withoutLiftedHold(r, lifted)) : line; } catch { return line; }
  }).join('\n'));
}

/** How the owner lifts the typed holds among these stops, or undefined when none is a typed hold. */
export function liftHint(stops: readonly StopLike[], branch?: string): string | undefined {
  const ids = [...new Set(stops.filter(s => typed(s) && Number.isFinite(Date.parse(s.at ?? ''))).map(holdId))];
  if (!ids.length) return undefined;
  return ids.map(id => `the owner lifts ${id} with: gstack-approvals add${branch ? ` --branch ${branch}` : ''} --ask "Lift owner hold ${id}?" --scope "ship_hold ${id}" --words "<the owner's exact words>" --by "<the owner>" --outcome approved`).join('; ');
}
