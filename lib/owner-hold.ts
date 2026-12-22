/**
 * A hold someone typed with `gstack-ship-receipt stop --reason` before the pull request was named, or a rejected `ship_hold`
 * approval. The text stays in this machine's records; the pull request gets a marker with the time and an id, so every machine
 * that lands it stops.
 */
import * as path from 'node:path';
import { readBranchRoundSummary, readShipHoldRows, type BranchRoundStop } from './branch-review-rounds';
import { isAuthoritativeForChannel } from './lab-provenance';
import { holdId, MARKER_RE, REJECTION_RUN, rejectionHoldId, shipHoldRejections } from './owner-hold-lift';
import { placeRunEntry, stopMarker } from './pr-review-history';
import { isTypedStop } from './review-stop-policy';
import { BIN_DIR, runScriptSync } from './script-invocation';
import { publicReceiptLeaks, receiptRuns, RUNS_RE } from './ship-receipt';

export { holdId } from './owner-hold-lift';

type Env = Record<string, string | undefined>;
type Hold = Pick<BranchRoundStop, 'at' | 'head' | 'tree' | 'reason'> & { run?: string };

/** The holds typed on this branch, each once: a later stop repeats the reason it inherited, here or from another machine's marker. */
export function typedHolds(cwd: string, env: Env = process.env, branch?: string): Hold[] {
  const stops = (readBranchRoundSummary(cwd, env, { branch })?.stops ?? []).filter(s => isAuthoritativeForChannel(s, env) && isTypedStop(s) && !MARKER_RE.test(s.reason ?? ''));
  return stops.filter((s, i) => stops.findIndex(t => t.reason === s.reason) === i);
}

const markerText = (at: string | undefined, id: string) => `Owner hold, set ${at}. See the machine that set it (${id})`;

/** What the pull request says in place of a hold's own words; another machine's marker already says it. */
export const holdMarkerReason = (h: Pick<Hold, 'run' | 'head' | 'at' | 'reason'>): string =>
  MARKER_RE.test(h.reason ?? '') ? h.reason! : markerText(h.at, holdId(h));

/** What this machine's approval record says other machines should see: holds to show, and ids the owner has since approved. */
export function rejectedHolds(cwd: string, branch: string, at: { head: string; tree: string }, env: Env = process.env): { holds: Hold[]; cleared: string[]; unreadable?: string } {
  const read = readShipHoldRows(cwd, env, branch);
  if ('refused' in read) return { holds: [], cleared: [], unreadable: read.refused[0]?.words };
  const { active, cleared } = shipHoldRejections(read.rows.filter(r => isAuthoritativeForChannel(r, env)));
  return { cleared, holds: active.map(r => ({ ...at, run: REJECTION_RUN, at: r.recorded_at, reason: markerText(r.recorded_at, rejectionHoldId(r.id)) })) };
}

export const withoutHoldMarkers = (body: string, ids: readonly string[]): string => !ids.length ? body : body.replace(RUNS_RE, block => {
  const lines = block.split('\n'), kept = lines.filter(line => {
    try { const r = JSON.parse(line); return !(r?.mark === 'stop' && MARKER_RE.test(r.reason ?? '') && ids.includes(holdId(r))); } catch { return true; }
  });
  return kept.length === lines.length ? block : kept.some(line => line.startsWith('{')) ? kept.join('\n') : '';
});

export const holdsNotIn = (body: string, holds: readonly Hold[]): Hold[] => {
  const shown = receiptRuns(body).filter(r => r.mark === 'stop');
  return holds.filter(h => !shown.some(r => holdId(r) === holdId(h)
    || (r.run === h.run && r.head.toLowerCase() === h.head.toLowerCase() && (r.at === h.at || r.reason === h.reason))));
};

/** `body` with a marker for each hold. A run name that may not be public is replaced by the hold's id. */
export const withHoldMarkers = (body: string, holds: readonly Hold[], env?: NodeJS.ProcessEnv): string => holds.reduce((b, h) => placeRunEntry(b, stopMarker({
  head: h.head, tree: h.tree, run: publicReceiptLeaks({ run: h.run }).length ? holdId(h) : h.run ?? 'unknown', at: h.at, explicit_human_stop: true, env, reason: holdMarkerReason(h),
})), body);

/** `gstack-ship-queue ready`'s call: put this machine's holds and open findings into the pull request before anything else can refuse. */
export function shareHoldsWithPr(cwd: string, pr: string): string[] {
  const r = runScriptSync(path.join(BIN_DIR, 'gstack-ship-receipt'), ['hold', '--pr', pr], { cwd, encoding: 'utf8', timeout: 180_000 });
  return `${r.stdout ?? ''}${r.stderr ?? ''}`.split('\n').filter(Boolean);
}
