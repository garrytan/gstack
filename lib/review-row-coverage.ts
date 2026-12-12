/**
 * review-row-coverage — zero-dependency whole-PR review-row coverage helpers
 * shared by lib/ship-receipt-loop.ts and lib/review-scope-integrity.ts.
 * Kept leaf-only so bin/gstack-ship-receipt never pulls lib/review-ledger.ts
 * or scripts/resolvers/* into an installed skill checkout.
 */
const HEX_SHA = /^[0-9a-f]{40,64}$/i;

function isWholePrPassShape(
  r: Record<string, any>,
  mergeBase: string | null,
  mergeBaseOf?: (commit: string) => string | null,
): boolean {
  if (!r || r.via !== 'ship' || r.skill !== 'review') return false;
  if (r.completed !== true) return false;
  if (r.scope === 'scoped' || r.scope === 'fix-range') return false;
  if (r.range_base == null) return true;
  if (typeof r.range_base !== 'string') return false;
  const rb = r.range_base.toLowerCase();
  if (mergeBase && rb === mergeBase.toLowerCase()) return true;
  const commit = typeof r.commit_full === 'string' && HEX_SHA.test(r.commit_full) ? r.commit_full.toLowerCase() : null;
  if (commit && mergeBaseOf) {
    const rowMb = mergeBaseOf(commit);
    if (rowMb && rb === rowMb.toLowerCase()) return true;
  }
  return false;
}

export function isVerifiedWholePrRow(
  r: Record<string, any>,
  mergeBase: string | null,
  mergeBaseOf?: (commit: string) => string | null,
): boolean {
  if (!isWholePrPassShape(r, mergeBase, mergeBaseOf)) return false;
  const st = r.review_binding?.state;
  return st === 'verified' || st === 'incomplete';
}

/**
 * True when an earlier completed whole-PR review pass covers mergeBase..targetCommit.
 * Also accepts Step 9.4 fix-first Pass 1 rows (review_binding.state === 'changed') when
 * start_wtree matches targetCommit^{tree} and targetCommit is at or before commit_full.
 */
export function hasCoveringWholePrPass(
  rows: readonly Record<string, any>[],
  targetCommit: string,
  mergeBase: string | null,
  isAncestor: (anc: string, desc: string) => boolean,
  treeOf?: (commit: string) => string | null,
  mergeBaseOf?: (commit: string) => string | null,
): boolean {
  const target = targetCommit.toLowerCase();
  let targetTree: string | null | undefined;
  const resolveTargetTree = () => {
    if (targetTree === undefined) targetTree = treeOf?.(target)?.toLowerCase() ?? null;
    return targetTree;
  };
  return rows.some(r => {
    if (!isWholePrPassShape(r, mergeBase, mergeBaseOf)) return false;
    const commit = typeof r.commit_full === 'string' ? r.commit_full.toLowerCase() : '';
    if (!HEX_SHA.test(commit)) return false;
    const st = r.review_binding?.state;
    if (st === 'verified' || st === 'incomplete') {
      return commit === target || isAncestor(target, commit);
    }
    if (st === 'changed') {
      const startWtree = typeof r.review_binding?.start_wtree === 'string' ? r.review_binding.start_wtree.toLowerCase() : '';
      if (!HEX_SHA.test(startWtree)) return false;
      const tTree = resolveTargetTree();
      if (!tTree || startWtree !== tTree) return false;
      return commit === target || isAncestor(target, commit);
    }
    return false;
  });
}
