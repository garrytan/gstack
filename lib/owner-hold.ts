/**
 * A hold someone typed with `gstack-ship-receipt stop --reason` before the pull request was named. The text stays in this
 * machine's round ledger; the pull request gets a marker with the time and an id, so every machine that lands it stops.
 */
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { readBranchRoundSummary, type BranchRoundStop } from './branch-review-rounds';
import { isAuthoritativeForChannel } from './lab-provenance';
import { placeRunEntry, stopMarker } from './pr-review-history';
import { isTypedStop } from './review-stop-policy';
import { BIN_DIR, runScriptSync } from './script-invocation';
import { publicReceiptLeaks, receiptRuns } from './ship-receipt';

type Env = Record<string, string | undefined>;
type Hold = Pick<BranchRoundStop, 'at' | 'head' | 'tree' | 'reason'> & { run?: string };

const MARKER_RE = /^Owner hold, set \S+\. See the machine that set it \(hold-[0-9a-f]{12}\)$/;

/** The same on every machine: the local stop and its marker share the run, commit and time. */
export const holdId = (h: { run?: string; head: string; at?: string }): string =>
  `hold-${createHash('sha256').update([h.run ?? '', h.head.toLowerCase(), h.at ?? ''].join('\n')).digest('hex').slice(0, 12)}`;

/** The holds typed on this branch, each once: a later stop repeats the reason it inherited, here or from another machine's marker. */
export function typedHolds(cwd: string, env: Env = process.env): Hold[] {
  const stops = (readBranchRoundSummary(cwd, env)?.stops ?? []).filter(s => isAuthoritativeForChannel(s, env) && isTypedStop(s) && !MARKER_RE.test(s.reason ?? ''));
  return stops.filter((s, i) => stops.findIndex(t => t.reason === s.reason) === i);
}

/** What the pull request says in place of a hold's own words; another machine's marker already says it. */
export const holdMarkerReason = (h: Pick<Hold, 'run' | 'head' | 'at' | 'reason'>): string =>
  MARKER_RE.test(h.reason ?? '') ? h.reason! : `Owner hold, set ${h.at}. See the machine that set it (${holdId(h)})`;

export const holdsNotIn = (body: string, holds: readonly Hold[]): Hold[] => {
  const shown = receiptRuns(body).filter(r => r.mark === 'stop');
  return holds.filter(h => !shown.some(r => r.reason === holdMarkerReason(h)
    || (r.run === h.run && r.head.toLowerCase() === h.head.toLowerCase() && (r.at === h.at || r.reason === h.reason))));
};

/** `body` with a marker for each hold. A run name that may not be public is replaced by the hold's id. */
export const withHoldMarkers = (body: string, holds: readonly Hold[], env?: NodeJS.ProcessEnv): string => holds.reduce((b, h) => placeRunEntry(b, stopMarker({
  head: h.head, tree: h.tree, run: publicReceiptLeaks({ run: h.run }).length ? holdId(h) : h.run ?? 'unknown', at: h.at, explicit_human_stop: true, env, reason: holdMarkerReason(h),
})), body);

/** `gstack-ship-queue ready`'s call: put this machine's holds into the pull request before anything else can refuse. */
export function shareHoldsWithPr(cwd: string, pr: string): string[] {
  if (!typedHolds(cwd).length) return [];
  const r = runScriptSync(path.join(BIN_DIR, 'gstack-ship-receipt'), ['hold', '--pr', pr], { cwd, encoding: 'utf8', timeout: 180_000 });
  return `${r.stdout ?? ''}${r.stderr ?? ''}`.split('\n').filter(Boolean);
}
