/**
 * review-row-coverage — zero-dependency whole-PR review-row coverage helpers
 * shared by lib/ship-receipt-loop.ts and lib/review-scope-integrity.ts.
 * Kept leaf-only so bin/gstack-ship-receipt never pulls lib/review-ledger.ts
 * or scripts/resolvers/* into an installed skill checkout.
 */
const HEX_SHA = /^[0-9a-f]{40,64}$/i;
export const VERSIONED_MANIFEST_BASENAMES = new Set(['package.json', 'package-lock.json', 'npm-shrinkwrap.json']);

/**
 * When a review-log row's pass started: the logger's own `review_binding.started_at`
 * first, and the writer-typed `timestamp` only when the logger stamped nothing.
 */
export function rowTime(row: Record<string, any>): number {
  for (const value of [row.review_binding?.started_at, row.timestamp]) {
    const ms = typeof value === 'string' ? Date.parse(value) : NaN;
    if (Number.isFinite(ms)) return ms;
  }
  return NaN;
}

/**
 * True when `rel` is a versioned npm manifest or lockfile whose `before` -> `after` JSON
 * differs only in top-level `version` and/or `packages[""].version` (matching gstack-version-bump
 * and versionOnlyEdit). Refuses created/deleted files, invalid JSON, and dependency/script edits.
 */
export function isVersionOnlyManifestDiff(rel: string, before: string | null, after: string | null): boolean {
  const base = rel.split('/').pop() ?? rel;
  if (!VERSIONED_MANIFEST_BASENAMES.has(base) || !before || !after) return false;
  const strip = (raw: string): string | null => {
    const o = JSON.parse(raw);
    if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
    if (o.version !== undefined && typeof o.version !== 'string') return null;
    delete o.version;
    const rootPkg = o.packages && typeof o.packages === 'object' && !Array.isArray(o.packages) ? o.packages[''] : undefined;
    if (rootPkg && typeof rootPkg === 'object' && !Array.isArray(rootPkg)) {
      if (rootPkg.version !== undefined && typeof rootPkg.version !== 'string') return null;
      delete rootPkg.version;
    }
    return JSON.stringify(o);
  };
  try {
    const a = strip(before);
    const b = strip(after);
    return a !== null && b !== null && a === b;
  } catch {
    return false;
  }
}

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

/** True when a CURRENT review row bound to a clean committed tree rather than a dirty working tree. */
export function rowBoundToCommittedTree(r: Record<string, any>, headTree: string | undefined): boolean {
  if (!headTree) return true;
  const b = r.review_binding;
  if (!b || b.start_wtree !== headTree || b.end_wtree !== headTree) return false;
  if (r.wtree != null && r.wtree !== headTree) return false;
  if (r.dirty === true || (r.tree && r.tree !== headTree)) return b.state === 'verified' && r.wtree === headTree;
  return b.state === 'verified' || b.state === 'incomplete';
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
 * True when completed whole-PR / chained range-base review passes cover mergeBase..targetCommit.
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
  visited: Set<string> = new Set(),
): boolean {
  const target = targetCommit.toLowerCase();
  if (visited.has(target)) return false;
  visited.add(target);
  let targetTree: string | null | undefined;
  const resolveTargetTree = () => {
    if (targetTree === undefined) targetTree = treeOf?.(target)?.toLowerCase() ?? null;
    return targetTree;
  };
  const coversTarget = (r: Record<string, any>): boolean => {
    const commit = typeof r.commit_full === 'string' ? r.commit_full.toLowerCase() : '';
    if (!HEX_SHA.test(commit)) return false;
    const st = r.review_binding?.state;
    if (st === 'verified' || st === 'incomplete') {
      if (r.dirty === true || (r.tree && r.review_binding.start_wtree !== r.tree)) {
        const tree = resolveTargetTree();
        return !!tree && rowBoundToCommittedTree(r, tree) && (commit === target || isAncestor(commit, target));
      }
      return commit === target || isAncestor(target, commit);
    }
    if (st === 'changed') {
      const startWtree = typeof r.review_binding?.start_wtree === 'string' ? r.review_binding.start_wtree.toLowerCase() : '';
      if (!HEX_SHA.test(startWtree)) return false;
      const tTree = resolveTargetTree();
      return !!tTree && startWtree === tTree && (commit === target || isAncestor(target, commit));
    }
    return false;
  };
  for (const r of rows) {
    if (!r || r.via !== 'ship' || r.skill !== 'review' || r.completed !== true) continue;
    if (r.scope === 'scoped' || r.scope === 'fix-range') continue;
    if (!coversTarget(r)) continue;
    if (isWholePrPassShape(r, mergeBase, mergeBaseOf)) return true;
    if (typeof r.range_base === 'string' && HEX_SHA.test(r.range_base)) {
      const rb = r.range_base.toLowerCase();
      if (rb !== target && isAncestor(rb, target)
        && hasCoveringWholePrPass(rows, rb, mergeBase, isAncestor, treeOf, mergeBaseOf, visited)) {
        return true;
      }
    }
  }
  return false;
}
