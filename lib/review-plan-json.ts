/**
 * review-plan-json — compacts per-file arrays in gstack-review-plan --json output
 * when review_exclude_paths is active so a PR touching 250k+ excluded files stays
 * well under caller maxBuffer limits while keeping every included and kept file
 * plus exact total/included/excluded counts intact.
 */
import type { PathLines } from './review-depth';

export interface PlanPathCounts {
  total: number;
  included: number;
  excluded: number;
  deleted_total: number;
  deleted_included: number;
  deleted_excluded: number;
}

export interface PlanPathsInput {
  perPath: readonly PathLines[];
  paths: readonly string[];
  deleted: readonly string[];
  stampOnly: readonly string[];
  drawings: readonly string[];
  executables: readonly string[];
  consumed: readonly string[] | 'all';
  excluded?: ReadonlySet<string> | null;
}

export interface CompactedPlanPaths {
  per_path: readonly PathLines[];
  paths: readonly string[];
  deleted: readonly string[];
  stamp_only: readonly string[];
  drawings: readonly string[];
  executables: readonly string[];
  consumed: readonly string[] | 'all';
  path_counts: PlanPathCounts;
}

export function compactPlanPaths(input: PlanPathsInput): CompactedPlanPaths {
  const ex = input.excluded;
  const omit = !!ex && ex.size > 0;
  const keep = (p: string) => !ex!.has(p);
  const outPerPath = omit ? input.perPath.filter(e => keep(e.path)) : input.perPath;
  const outPaths = omit ? input.paths.filter(keep) : input.paths;
  const outDeleted = omit ? input.deleted.filter(keep) : input.deleted;
  const outStampOnly = omit ? input.stampOnly.filter(keep) : input.stampOnly;
  const outDrawings = omit ? input.drawings.filter(keep) : input.drawings;
  const outExecutables = omit ? input.executables.filter(keep) : input.executables;
  const outConsumed = omit && Array.isArray(input.consumed) ? input.consumed.filter(keep) : input.consumed;
  return {
    per_path: outPerPath,
    paths: outPaths,
    deleted: outDeleted,
    stamp_only: outStampOnly,
    drawings: outDrawings,
    executables: outExecutables,
    consumed: outConsumed,
    path_counts: {
      total: input.paths.length,
      included: outPaths.length,
      excluded: input.paths.length - outPaths.length,
      deleted_total: input.deleted.length,
      deleted_included: outDeleted.length,
      deleted_excluded: input.deleted.length - outDeleted.length,
    },
  };
}
