/** review-loop-receipt: the `review_loop` field of a ship receipt, as `gstack-ship-receipt` takes it from --review-loop. */
import type { ShipReceipt } from './headless-artifacts';

/** The loop counters the factory scorecard reads (passes, blocking_found, deferred), as `write --review-loop` records them. */
export type ReviewLoopReceipt = NonNullable<ShipReceipt['review_loop']>;
export function parseReviewLoop(value: unknown): ReviewLoopReceipt | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const n = (k: string) => (typeof v[k] === 'number' && Number.isInteger(v[k]) && (v[k] as number) >= 0 ? (v[k] as number) : undefined);
  const passes = v.passes === undefined ? n('rounds') ?? 0 : n('passes'); const blocking = n('blocking_found'); const deferred = n('deferred');
  if (passes === undefined || blocking === undefined || deferred === undefined) return undefined;
  const out: ReviewLoopReceipt = { passes, blocking_found: blocking, deferred };
  if (v.mode === 'legacy-unique-proof' || v.mode === 'strict') out.mode = v.mode;
  if (v.mode === 'legacy-unique-proof' && v.proof && typeof v.proof === 'object' && !Array.isArray(v.proof)) {
    const p = v.proof as Record<string, unknown>;
    if (['run', 'head', 'tree', 'merge_base', 'since', 'pass', 'digest'].every(k => typeof p[k] === 'string')) {
      out.proof = {
        run: p.run as string, head: p.head as string, tree: p.tree as string,
        merge_base: p.merge_base as string, since: p.since as string, pass: p.pass as string, digest: p.digest as string,
      };
    }
  }
  if (n('noted') !== undefined) out.noted = n('noted');
  if (n('fixed') !== undefined) out.fixed = n('fixed');
  if (typeof v.scope === 'string') out.scope = v.scope.slice(0, 20);
  if (n('fix_checks') !== undefined) out.fix_checks = n('fix_checks');
  if (n('rounds') !== undefined) out.rounds = n('rounds');
  if (n('scoped')) out.scoped = n('scoped');
  if (n('est_input_tokens') !== undefined) out.est_input_tokens = n('est_input_tokens');
  if (n('unrecorded')) out.unrecorded = n('unrecorded');
  if (n('ledgers_read')) out.ledgers_read = n('ledgers_read');
  const unbound = Array.isArray(v.unbound) ? v.unbound.length : n('unbound');
  if (unbound) out.unbound = unbound;
  if (v.dispatches && typeof v.dispatches === 'object' && !Array.isArray(v.dispatches)) {
    const d = Object.fromEntries(Object.entries(v.dispatches as Record<string, unknown>)
      .filter(([k, c]) => /^[a-z][a-z0-9-]{0,39}$/.test(k) && typeof c === 'number' && Number.isInteger(c) && c >= 0).slice(0, 12)) as Record<string, number>;
    if (Object.keys(d).length) out.dispatches = d;
  }
  return out;
}
